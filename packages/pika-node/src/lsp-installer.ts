/**
 * Isolated automatic LSP provisioning, host-boot-scoped durable `.leases/` quarantine,
 * interruption-closed 6-row `.promote.json` crash recovery, forced in-mutex `Allowlist.reload(true)`
 * authorization, and `initialize -> initialized -> shutdown -> exit` smoke probing (RFC-011 §4.2.1–§4.2.3).
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	createWriteStream,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import type {
	LspInstallCancelResult,
	LspInstallResult,
	LspUninstallResult,
	NodeEvent,
} from "@pika/protocol/protocol";
import { inside } from "./checkouts.ts";
import type { Peer } from "./daemon.ts";
import { redactSecrets } from "./diagnostics.ts";
import { NodeError } from "./errors.ts";
import type { LspInstallerBridge, LspProcessLease, ManagedServerResolution } from "./lsp.ts";
import {
	buildSanitizedLspEnv,
	findLspSpecById,
	LSP_CATALOG,
	type LspServerSpec,
	resolveTrustedHostBinary,
} from "./lsp-catalog.ts";
import {
	encodeLspFrame,
	groupAliveNonZombie,
	LspFrameParser,
	sanitizeOptionalLabel,
	sha256Hex,
	terminateProcessGroup,
	truncateUtf8,
} from "./lsp-framing.ts";
import type { MemoryBudget } from "./memory.ts";
import { type Paths, writeAtomic } from "./paths.ts";
import { Allowlist, resolveRealPathForPolicy } from "./store.ts";

const MiB = 1024 * 1024;
const INSTALL_RESERVE_BYTES = 512 * MiB;
const INSTALL_HEADROOM_BYTES = 256 * MiB;
const MAX_DOWNLOAD_BYTES = 256 * MiB;
const UNRESOLVED_STAGE_FENCE_MS = 10 * 60_000;
const READ_LEASE_UNINSTALL_WAIT_MS = 2_000;
const SMOKE_PROBE_TIMEOUT_MS = 15_000;
const NPM_INSTALL_TIMEOUT_MS = 180_000;
const RESTART_RACE_WAIT_MS = 1_000;

export const V1_LEASE_RE = /^v1-([0-9a-f]{12}|unknown)-[A-Za-z0-9._-]+\.json$/;
export const FUTURE_LEASE_RE = /^v[2-9]\d*-/;
export const TEMP_FILE_RE = /(?:\.\d+\.\d+\.[a-z0-9]{1,8}\.tmp|\.tmp\.\d+\.\d+\.[a-z0-9]+)$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

type LspStateEvent = Extract<NodeEvent, { type: "lsp.state" }>;

export type RecoveryState = "recovery_pending" | "ready" | "unsupported_future" | "corrupt";

export interface LspReadyManifest {
	manifestVersion: number;
	serverId: string;
	version: string;
	sdkVersion?: string;
	integrityHash: string;
	platform: string;
	arch: string;
	launch: { kind: "node" | "binary"; relEntry: string; args: string[] };
	stdlibRelPaths: string[];
	smokeProbedAt: number;
}

export interface LspPromoteJournal {
	journalVersion: number;
	priorCurrent: string | null;
	nextCurrent: string;
	priorPrevious: string | null;
}

export interface LspDurableLeaseFile {
	leaseVersion: number;
	leaseId: string;
	serverId: string;
	targetKind: "generation" | "stage";
	targetDirName: string;
	hostBootHash: string;
	pidNsId: string;
	daemonBootId: string;
	daemonPid: number;
	watchdogPid: number | null;
	pgid: number | null;
	leaderStartTime: number | null;
	state: "launching" | "running" | "stuck";
	createdAt: number;
}

export interface LspInstallerOptions {
	paths: Paths;
	memoryBudget: MemoryBudget;
	rawWorkspaceRoots: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
	getWatchdogInfo: () => { path: string; sha256: string; emptyCwd: string };
	stopServersForId: (serverId: string) => Promise<void>;
	clearStickyCrashForServerId: (serverId: string) => void;
	broadcastState: (event: LspStateEvent) => void;
	isPeerRegistered: (peer: Peer) => boolean;
	userHome?: string;
	log: (line: string) => void;
	/** Optional test/injection overrides */
	hostBootHash?: string;
	pidNsId?: string;
	now?: () => number;
	installIdGenerator?: () => string;
	npmCommandOverride?: (stageDir: string, spec: LspServerSpec) => { command: string; args: string[]; env?: Record<string, string> } | undefined;
	smokeProbeTimeoutMs?: number;
	npmTimeoutMs?: number;
	recoveryTimeoutMs?: number;
	restartRaceWaitMs?: number;
	maintenanceIntervalMs?: number;
	onAfterPromoteMutation?: (step: string) => void;
	/** Optional override for bundled lockfiles directory (tests). */
	lockfilesRootDir?: string;
	/** Start recovery automatically on construction (false when run.ts triggers post-bind). */
	autoRecover?: boolean;
}

interface ActiveInstallJob {
	serverId: string;
	initiator: { kind: "local_socket" } | { kind: "remote_client"; fingerprint: string };
	cancelled: boolean;
	stageDirName?: string;
	activeChild?: ChildProcess;
	activeWatchdogPipe?: Writable;
	activePgid?: number;
	abortController: AbortController;
	donePromise?: Promise<void>;
}

interface QuarantinedLeaseRecord {
	filePath: string;
	fileName: string;
	serverId: string;
	targetKind?: "generation" | "stage";
	targetDirName?: string;
	corrupt: boolean;
	pgid: number | null;
	sameBootAndNs: boolean;
	createdAt: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isOsJunk(name: string): boolean {
	return name === ".DS_Store" || name.startsWith("._");
}

function isSafeSingleSegment(name: unknown): name is string {
	return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." && SAFE_SEGMENT_RE.test(name);
}

export function detectHostBootHash(): string {
	try {
		if (process.platform === "darwin") {
			const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
				encoding: "utf8",
				timeout: 500,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			if (out.length > 0) return sha256Hex(out).slice(0, 12);
		} else if (process.platform === "linux") {
			const out = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			if (out.length > 0) return sha256Hex(out).slice(0, 12);
		}
	} catch {
		// Fall through to "unknown"
	}
	return "unknown";
}

export function detectPidNsId(): string {
	if (process.platform === "darwin") return "darwin";
	if (process.platform === "linux") {
		try {
			return readlinkSync("/proc/self/ns/pid");
		} catch {
			return "unknown";
		}
	}
	return "unknown";
}

function readSymlinkTargetName(linkPath: string): string | null {
	try {
		const st = lstatSync(linkPath);
		if (!st.isSymbolicLink()) return null;
		const target = readlinkSync(linkPath);
		if (!isSafeSingleSegment(target)) return null;
		return target;
	} catch {
		return null;
	}
}

function atomicFlipSymlink(linkPath: string, targetName: string): void {
	const tmp = `${linkPath}.${process.pid}.${Date.now()}.${randomBytes(3).toString("hex")}.tmp`;
	symlinkSync(targetName, tmp);
	renameSync(tmp, linkPath);
}

function unlinkIfExists(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/**
 * True streaming `https://` download + chunked SHA-256 verification + optional streaming gunzip (`<= 256 MiB`).
 * Exported for Phase 1C native servers (`rust-analyzer`) and offline loopback unit tests.
 */
export async function downloadAndVerifyHttpsArtifact(options: {
	url: string;
	expectedSha256: string;
	destPath: string;
	gunzip?: boolean;
	maxBytes?: number;
	allowLoopbackHttpForTests?: boolean;
	signal?: AbortSignal;
	fetchFn?: typeof fetch;
}): Promise<{ compressedBytes: number; writtenBytes: number; sha256: string }> {
	const parsedUrl = new URL(options.url);
	const isHttps = parsedUrl.protocol === "https:";
	const isLoopbackHttp =
		options.allowLoopbackHttpForTests === true &&
		parsedUrl.protocol === "http:" &&
		(parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost");
	if (!isHttps && !isLoopbackHttp) {
		throw new NodeError("invalid", `refusing non-https LSP artifact URL: ${options.url}`);
	}

	const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
	const res = await (options.fetchFn ?? fetch)(options.url, { signal: options.signal });
	if (!res.ok || !res.body) {
		throw new NodeError("io", `LSP artifact download failed with HTTP ${res.status}`);
	}

	const hash = createHash("sha256");
	let compressedBytes = 0;
	let writtenBytes = 0;

	const rawStream = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
	const meteredSource = new Readable({
		read() {},
	});
	rawStream.on("data", (chunk: Buffer) => {
		compressedBytes += chunk.length;
		if (compressedBytes > maxBytes) {
			const err = new NodeError("too_large", `LSP download exceeded ${maxBytes} bytes`);
			rawStream.destroy(err);
			meteredSource.destroy(err);
			return;
		}
		hash.update(chunk);
		meteredSource.push(chunk);
	});
	rawStream.on("end", () => meteredSource.push(null));
	rawStream.on("error", (err) => meteredSource.destroy(err));

	const outStream = createWriteStream(options.destPath, { mode: 0o600 });
	if (options.gunzip) {
		const gunzip = createGunzip();
		gunzip.on("data", (chunk: Buffer) => {
			writtenBytes += chunk.length;
			if (writtenBytes > maxBytes) {
				gunzip.destroy(new NodeError("too_large", `LSP gunzipped artifact exceeded ${maxBytes} bytes`));
			}
		});
		await pipeline(meteredSource, gunzip, outStream);
	} else {
		meteredSource.on("data", (chunk: Buffer) => {
			writtenBytes += chunk.length;
		});
		await pipeline(meteredSource, outStream);
	}

	const actualSha = hash.digest("hex");
	if (actualSha !== options.expectedSha256.toLowerCase()) {
		unlinkIfExists(options.destPath);
		throw new NodeError("invalid", `LSP artifact SHA-256 mismatch (${actualSha} !== ${options.expectedSha256})`);
	}
	return { compressedBytes, writtenBytes, sha256: actualSha };
}

export class LspInstaller implements LspInstallerBridge {
	readonly ready: Promise<void>;
	#resolveReady!: () => void;

	#options: LspInstallerOptions;
	#allowlist: Allowlist;
	#hostBootHash: string;
	#pidNsId: string;
	#daemonBootId: string;
	#disposed = false;

	/** Boot-snapshotted bundled lockfiles: serverId -> { packageJson, packageLockJson, integrityHash } */
	#lockfileSnapshots = new Map<string, { packageJson: string; packageLockJson: string; integrityHash: string }>();
	#recoveryStates = new Map<string, RecoveryState>();
	#serverLocks = new Map<string, Promise<unknown>>();
	#quarantinedLeases = new Map<string, QuarantinedLeaseRecord[]>();
	#clearedStageFences = new Set<string>();

	/** In-memory generation refcounts (non-locking synchronous release!). */
	#inMemoryGenLeases = new Map<string, number>();
	#genLeaseWaiters = new Map<string, Set<() => void>>();
	#activeStageDirs = new Set<string>();
	#activeInstall: ActiveInstallJob | undefined;
	#recoveryStarted = false;
	#maintenanceTimer: NodeJS.Timeout;

	constructor(options: LspInstallerOptions) {
		this.#options = options;
		this.#allowlist = new Allowlist(options.paths);
		this.#hostBootHash = options.hostBootHash ?? detectHostBootHash();
		this.#pidNsId = options.pidNsId ?? detectPidNsId();
		this.#daemonBootId = randomBytes(8).toString("hex");

		this.ready = new Promise<void>((res) => {
			this.#resolveReady = res;
		});

		// Pre-mark ALL known serverIds as `recovery_pending` before recovery runs.
		for (const spec of LSP_CATALOG) {
			this.#recoveryStates.set(spec.serverId, "recovery_pending");
		}

		// Snapshot all bundled lockfiles into memory at boot (survives macOS .app bundle deletion!).
		this.#snapshotBundledLockfiles();

		if (options.autoRecover !== false) {
			void this.recoverAndSweep();
		}

		this.#maintenanceTimer = setInterval(() => {
			void this.#reprobeQuarantinedLeases();
		}, options.maintenanceIntervalMs ?? 60_000);
		this.#maintenanceTimer.unref?.();
	}

	isProvisioningSupported(): boolean {
		return true;
	}

	getRecoveryState(serverId: string): RecoveryState {
		return this.#recoveryStates.get(serverId) ?? "recovery_pending";
	}

	#now(): number {
		return this.#options.now ? this.#options.now() : Date.now();
	}

	#toolsDir(): string {
		return this.#options.paths.toolsLspDir;
	}

	#stageRootDir(): string {
		return join(this.#toolsDir(), ".stage");
	}

	#serverDir(serverId: string): string {
		return join(this.#toolsDir(), serverId);
	}

	#leasesDir(serverId: string): string {
		return join(this.#serverDir(serverId), ".leases");
	}

	#promotePath(serverId: string): string {
		return join(this.#serverDir(serverId), ".promote.json");
	}

	#withServerLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.#serverLocks.get(serverId) ?? Promise.resolve();
		const run = prev.then(fn, fn);
		const tracked = run
			.then(
				() => {},
				() => {},
			)
			.finally(() => {
				if (this.#serverLocks.get(serverId) === tracked) {
					this.#serverLocks.delete(serverId);
				}
			});
		this.#serverLocks.set(serverId, tracked);
		return run;
	}

	#snapshotBundledLockfiles(): void {
		const rootDir =
			this.#options.lockfilesRootDir ??
			resolve(dirname(new URL(import.meta.url).pathname), "lsp-lockfiles");
		for (const spec of LSP_CATALOG) {
			if (!spec.lockfileDirName) continue;
			const dir = join(rootDir, spec.lockfileDirName);
			const pkgPath = join(dir, "package.json");
			const lockPath = join(dir, "package-lock.json");
			if (!existsSync(pkgPath) || !existsSync(lockPath)) continue;
			const packageJson = readFileSync(pkgPath, "utf8");
			const packageLockJson = readFileSync(lockPath, "utf8");
			const pkgSha = sha256Hex(packageJson);
			const lockSha = sha256Hex(packageLockJson);
			if (spec.lockfileDigests) {
				if (pkgSha !== spec.lockfileDigests.packageJsonSha256 || lockSha !== spec.lockfileDigests.packageLockJsonSha256) {
					this.#options.log(`lsp-installer: bundled lockfile digest mismatch for ${spec.serverId}; skipping snapshot`);
					continue;
				}
			}
			const integrityHash = sha256Hex(`${pkgSha}:${lockSha}`);
			this.#lockfileSnapshots.set(spec.serverId, { packageJson, packageLockJson, integrityHash });
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Boot Recovery & 6-Row `.promote.json` Crash-Recovery Matrix

	/**
	 * Post-bind boot recovery (`run.ts` calls strictly after `daemon.sock` bind succeeds):
	 * 1. Fast node-wide `.leases/` inventory across ALL known `serverId`s FIRST (preventing Server A
	 *    from bypassing Server B's stage lease if recovery aborts at 5 s!).
	 * 2. Per-server journal recovery inside `serverLocks` bounded by `5 s` abort signal.
	 */
	async recoverAndSweep(externalSignal?: AbortSignal): Promise<void> {
		if (this.#recoveryStarted) return await this.ready;
		this.#recoveryStarted = true;

		const timeoutMs = this.#options.recoveryTimeoutMs ?? 5_000;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref?.();
		const onExternalAbort = () => controller.abort();
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

		try {
			const serverIds = this.#discoverAllServerIds();
			for (const sid of serverIds) {
				if (!this.#recoveryStates.has(sid)) {
					this.#recoveryStates.set(sid, "recovery_pending");
				}
			}

			// Step 1: Fast node-wide lease inventory across ALL known serverIds BEFORE journal recovery!
			for (const sid of serverIds) {
				if (controller.signal.aborted || this.#disposed) break;
				await this.#withServerLock(sid, async () => {
					await this.#inventoryLeasesForServerInLock(sid, controller.signal);
				});
			}

			// Step 2: Per-server journal & GC recovery
			for (const sid of serverIds) {
				if (controller.signal.aborted || this.#disposed) break;
				await this.#withServerLock(sid, async () => {
					await this.#recoverServerInLock(sid, controller.signal);
				});
			}
		} catch (error) {
			this.#options.log(`lsp-installer: boot recovery error: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearTimeout(timer);
			externalSignal?.removeEventListener("abort", onExternalAbort);
			this.#resolveReady();
		}
	}

	#discoverAllServerIds(): string[] {
		const ids = new Set<string>(LSP_CATALOG.map((s) => s.serverId));
		const tools = this.#toolsDir();
		if (existsSync(tools)) {
			try {
				for (const name of readdirSync(tools)) {
					if (name.startsWith(".") || !isSafeSingleSegment(name)) continue;
					try {
						if (lstatSync(join(tools, name)).isDirectory()) ids.add(name);
					} catch {
						// Ignore
					}
				}
			} catch {
				// Ignore
			}
		}
		return [...ids];
	}

	/**
	 * Future-first lease classification + confirmed host-reboot cleanup + same-boot conservative quarantine
	 * (RFC-011 §4.2.2 #3). Returns `true` if `unsupported_future`, else `false`.
	 */
	async #inventoryLeasesForServerInLock(serverId: string, signal?: AbortSignal): Promise<boolean> {
		const sDir = this.#serverDir(serverId);
		const lDir = this.#leasesDir(serverId);
		const quarantined: QuarantinedLeaseRecord[] = [];
		this.#quarantinedLeases.set(serverId, quarantined);

		if (!existsSync(sDir)) {
			return false;
		}

		// 1. Future-first inspection BEFORE ANY deletion!
		const promoteCheck = this.#classifyFuturePromoteState(serverId);
		if (promoteCheck === "unsupported_future") {
			this.#recoveryStates.set(serverId, "unsupported_future");
			return true;
		}

		const leaseFiles = existsSync(lDir) ? readdirSync(lDir) : [];
		const tempFilesToClean: string[] = [];
		const v1Files: Array<{ name: string; filePath: string; fileBootHash: string }> = [];
		const strayCorruptFiles: Array<{ name: string; filePath: string }> = [];

		for (const name of leaseFiles) {
			if (isOsJunk(name)) continue;
			const full = join(lDir, name);

			// Strict precedence: V1_LEASE_RE / FUTURE_LEASE_RE checked BEFORE TEMP_FILE_RE!
			if (FUTURE_LEASE_RE.test(name)) {
				this.#recoveryStates.set(serverId, "unsupported_future");
				return true;
			}
			const v1Match = V1_LEASE_RE.exec(name);
			if (v1Match) {
				// Peek JSON for leaseVersion > 1 ONLY when same-boot or unknown (wait: on future-first, check ANY readable v1 file for leaseVersion > 1?
				// RFC-011 §4.2.2 #3 step 1: "If ANY non-temp file in .leases/ matches FUTURE_LEASE_RE OR parses with leaseVersion > 1" -> unsupported_future!)
				try {
					const parsed = JSON.parse(readFileSync(full, "utf8"));
					if (isRecord(parsed) && typeof parsed.leaseVersion === "number" && parsed.leaseVersion > 1) {
						this.#recoveryStates.set(serverId, "unsupported_future");
						return true;
					}
				} catch {
					// Unparseable JSON handled below (reboot unlinks, same-boot marks corrupt)
				}
				v1Files.push({ name, filePath: full, fileBootHash: v1Match[1]! });
				continue;
			}
			if (TEMP_FILE_RE.test(name)) {
				tempFilesToClean.push(full);
				continue;
			}
			// Non-future foreign file (not OS junk, not temp, not V1_LEASE_RE) -> inspect for leaseVersion > 1 else corrupt!
			try {
				const parsed = JSON.parse(readFileSync(full, "utf8"));
				if (isRecord(parsed) && typeof parsed.leaseVersion === "number" && parsed.leaseVersion > 1) {
					this.#recoveryStates.set(serverId, "unsupported_future");
					return true;
				}
			} catch {
				// Ignore
			}
			strayCorruptFiles.push({ name, filePath: full });
		}

		// Step 1 passed (not unsupported_future) -> safe to delete leftover temp files in `.leases/`!
		for (const tmp of tempFilesToClean) {
			unlinkIfExists(tmp);
		}
		for (const stray of strayCorruptFiles) {
			const mtime = this.#safeMtime(stray.filePath);
			quarantined.push({
				filePath: stray.filePath,
				fileName: stray.name,
				serverId,
				corrupt: true,
				pgid: null,
				sameBootAndNs: false,
				createdAt: mtime,
			});
		}

		// 2. Confirmed host-reboot cleanup & 3. Same-boot conservative quarantine
		for (const item of v1Files) {
			if (signal?.aborted) break;

			// Confirmed host reboot -> unlink immediately without parsing or signalling!
			if (
				this.#hostBootHash !== "unknown" &&
				item.fileBootHash !== "unknown" &&
				item.fileBootHash !== this.#hostBootHash
			) {
				unlinkIfExists(item.filePath);
				continue;
			}

			// Same host boot (or unknown hash): parse & validate schema
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(item.filePath, "utf8"));
			} catch {
				quarantined.push({
					filePath: item.filePath,
					fileName: item.name,
					serverId,
					corrupt: true,
					pgid: null,
					sameBootAndNs: false,
					createdAt: this.#safeMtime(item.filePath),
				});
				continue;
			}

			const valid = this.#parseValidV1Lease(parsed, serverId);
			if (!valid) {
				quarantined.push({
					filePath: item.filePath,
					fileName: item.name,
					serverId,
					corrupt: true,
					pgid: null,
					sameBootAndNs: false,
					createdAt: this.#safeMtime(item.filePath),
				});
				continue;
			}

			// Our own active in-process lease -> never touch!
			if (valid.daemonBootId === this.#daemonBootId) continue;

			const createdAt = valid.createdAt || this.#safeMtime(item.filePath);

			// Unknown hostBootHash -> conservative quarantine
			if (this.#hostBootHash === "unknown" || item.fileBootHash === "unknown") {
				quarantined.push({
					filePath: item.filePath,
					fileName: item.name,
					serverId,
					targetKind: valid.targetKind,
					targetDirName: valid.targetDirName,
					corrupt: false,
					pgid: valid.pgid,
					sameBootAndNs: false,
					createdAt,
				});
				continue;
			}

			// Cross-PID-namespace on same host boot -> ZERO kill, ZERO /proc probe, ZERO unlink!
			if (valid.pidNsId !== this.#pidNsId || valid.pidNsId === "unknown" || this.#pidNsId === "unknown") {
				quarantined.push({
					filePath: item.filePath,
					fileName: item.name,
					serverId,
					targetKind: valid.targetKind,
					targetDirName: valid.targetDirName,
					corrupt: false,
					pgid: valid.pgid,
					sameBootAndNs: false,
					createdAt,
				});
				continue;
			}

			// Same host boot AND same known pidNsId
			if (valid.state === "launching" || valid.pgid === null) {
				quarantined.push({
					filePath: item.filePath,
					fileName: item.name,
					serverId,
					targetKind: valid.targetKind,
					targetDirName: valid.targetDirName,
					corrupt: false,
					pgid: null,
					sameBootAndNs: true,
					createdAt,
				});
				continue;
			}

			// `1_000 ms` restart-race wait when `state === "running"` and PGID still alive (old watchdog finishing `<= 800 ms` sweep)
			const raceWaitMs = this.#options.restartRaceWaitMs ?? RESTART_RACE_WAIT_MS;
			if (valid.state === "running" && (await groupAliveNonZombie(valid.pgid, Date.now() + 100))) {
				const waitUntil = Date.now() + raceWaitMs;
				while (Date.now() < waitUntil && !signal?.aborted) {
					if (!existsSync(item.filePath)) break;
					const stillAlive = await groupAliveNonZombie(valid.pgid, Date.now() + 80);
					if (!stillAlive) break;
					await new Promise((r) => setTimeout(r, 50));
				}
				if (!existsSync(item.filePath)) continue;
			}

			// Final non-zombie check: false -> 100% proven dead -> unlink; true -> keep & quarantine (zero signals!)
			const stillAlive = await groupAliveNonZombie(valid.pgid, Date.now() + 200);
			if (!stillAlive) {
				unlinkIfExists(item.filePath);
				continue;
			}

			if (valid.state === "running") {
				try {
					writeAtomic(item.filePath, `${JSON.stringify({ ...valid, state: "stuck" })}\n`, 0o600);
				} catch {
					// Preserve original file intact
				}
			}
			quarantined.push({
				filePath: item.filePath,
				fileName: item.name,
				serverId,
				targetKind: valid.targetKind,
				targetDirName: valid.targetDirName,
				corrupt: false,
				pgid: valid.pgid,
				sameBootAndNs: true,
				createdAt,
			});
		}

		if (quarantined.some((q) => q.corrupt)) {
			this.#recoveryStates.set(serverId, "corrupt");
		}
		return false;
	}

	#parseValidV1Lease(raw: unknown, serverId: string): LspDurableLeaseFile | undefined {
		if (!isRecord(raw)) return undefined;
		if (raw.leaseVersion !== 1) return undefined;
		if (typeof raw.leaseId !== "string" || !raw.leaseId) return undefined;
		if (raw.serverId !== serverId) return undefined;
		if (raw.targetKind !== "generation" && raw.targetKind !== "stage") return undefined;
		if (!isSafeSingleSegment(raw.targetDirName)) return undefined;
		if (typeof raw.hostBootHash !== "string" || typeof raw.pidNsId !== "string") return undefined;
		if (typeof raw.daemonBootId !== "string") return undefined;
		if (raw.state !== "launching" && raw.state !== "running" && raw.state !== "stuck") return undefined;
		const pgid = raw.pgid;
		if (pgid !== null && (typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid <= 0)) return undefined;
		return {
			leaseVersion: 1,
			leaseId: raw.leaseId,
			serverId: raw.serverId,
			targetKind: raw.targetKind,
			targetDirName: raw.targetDirName,
			hostBootHash: raw.hostBootHash,
			pidNsId: raw.pidNsId,
			daemonBootId: raw.daemonBootId,
			daemonPid: typeof raw.daemonPid === "number" ? raw.daemonPid : 0,
			watchdogPid: typeof raw.watchdogPid === "number" ? raw.watchdogPid : null,
			pgid,
			leaderStartTime: typeof raw.leaderStartTime === "number" ? raw.leaderStartTime : null,
			state: raw.state,
			createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
		};
	}

	#classifyFuturePromoteState(serverId: string): "unsupported_future" | "ok" {
		const promoteFile = this.#promotePath(serverId);
		if (!existsSync(promoteFile)) return "ok";
		try {
			const raw = JSON.parse(readFileSync(promoteFile, "utf8"));
			if (isRecord(raw) && typeof raw.journalVersion === "number" && raw.journalVersion > 1) {
				return "unsupported_future";
			}
			if (isRecord(raw) && raw.journalVersion === 1) {
				const sDir = this.#serverDir(serverId);
				const targets = new Set<string>();
				for (const key of ["priorCurrent", "nextCurrent", "priorPrevious"] as const) {
					if (isSafeSingleSegment(raw[key])) targets.add(raw[key]);
				}
				const cur = readSymlinkTargetName(join(sDir, "current"));
				const prev = readSymlinkTargetName(join(sDir, "previous"));
				if (cur) targets.add(cur);
				if (prev) targets.add(prev);
				for (const target of targets) {
					if (this.#inspectGenerationManifest(serverId, target).kind === "future") {
						return "unsupported_future";
					}
				}
			}
		} catch {
			// Unparseable JSON handled in Row 6 ("corrupt")
		}
		return "ok";
	}

	/** Executes the interruption-closed 6-row `.promote.json` recovery matrix + GC sweep inside `serverLocks`. */
	async #recoverServerInLock(serverId: string, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return;

		// Ensure lease inventory ran (covers direct recovery triggered by `lsp.uninstall` when recovery_pending!)
		if (!this.#quarantinedLeases.has(serverId)) {
			const isFuture = await this.#inventoryLeasesForServerInLock(serverId, signal);
			if (isFuture) return;
		}
		if (this.#recoveryStates.get(serverId) === "unsupported_future") return;

		const hasCorruptLease = (this.#quarantinedLeases.get(serverId) ?? []).some((q) => q.corrupt);
		const sDir = this.#serverDir(serverId);
		if (!existsSync(sDir)) {
			if (!hasCorruptLease) this.#recoveryStates.set(serverId, "ready");
			return;
		}

		const curLink = join(sDir, "current");
		const prevLink = join(sDir, "previous");
		const promoteFile = this.#promotePath(serverId);
		const cur = readSymlinkTargetName(curLink);
		const prev = readSymlinkTargetName(prevLink);

		// Row 1: `.promote.json` absent
		if (!existsSync(promoteFile)) {
			if (hasCorruptLease) {
				this.#recoveryStates.set(serverId, "corrupt");
				return;
			}
			if (prev !== null) {
				const prevInfo = this.#inspectGenerationManifest(serverId, prev);
				if (prevInfo.kind !== "future") {
					if (cur === null || prev === cur || prevInfo.kind !== "valid_v1") {
						unlinkIfExists(prevLink);
					}
				}
			}
			this.#recoveryStates.set(serverId, "ready");
			await this.#sweepUnreferencedAndTrashInLock(serverId);
			return;
		}

		// Parse `.promote.json`
		let rawJournal: unknown;
		try {
			rawJournal = JSON.parse(readFileSync(promoteFile, "utf8"));
		} catch {
			this.#recoveryStates.set(serverId, "corrupt");
			return;
		}

		// Row 5: `journalVersion > 1` -> unsupported_future, byte-for-byte untouched!
		if (isRecord(rawJournal) && typeof rawJournal.journalVersion === "number" && rawJournal.journalVersion > 1) {
			this.#recoveryStates.set(serverId, "unsupported_future");
			return;
		}

		// Row 6 schema check (incl. `nextCurrent === priorCurrent`)
		const journal = this.#parseValidV1Journal(rawJournal);
		if (!journal) {
			this.#recoveryStates.set(serverId, "corrupt");
			return;
		}

		const A = journal.priorCurrent;
		const B = journal.priorPrevious;
		const C = journal.nextCurrent;

		// Row 2: ANY referenced target (C, A, B, cur, prev) has `manifestVersion > 1` -> unsupported_future!
		for (const candidate of [C, A, B, cur, prev]) {
			if (candidate && this.#inspectGenerationManifest(serverId, candidate).kind === "future") {
				this.#recoveryStates.set(serverId, "unsupported_future");
				return;
			}
		}

		// Closed state set S = { (A, B), (C, B), (C, A) }
		const isStateAB = cur === A && prev === B;
		const isStateCB = cur === C && prev === B;
		const isStateCA = cur === C && prev === A;

		if (!isStateAB && !isStateCB && !isStateCA) {
			// Row 6: unexpected (current, previous) outside S -> corrupt!
			this.#recoveryStates.set(serverId, "corrupt");
			return;
		}

		// Row 3: `(current, previous) === (A, B)` (neither flipped)
		if (isStateAB) {
			unlinkIfExists(promoteFile);
			this.#options.onAfterPromoteMutation?.("row3_delete_journal");
			this.#recoveryStates.set(serverId, hasCorruptLease ? "corrupt" : "ready");
			if (!hasCorruptLease) {
				await this.#sweepUnreferencedAndTrashInLock(serverId);
			}
			return;
		}

		// Row 4: `(current, previous) in { (C, B), (C, A) }`
		const cValid = this.#inspectGenerationManifest(serverId, C).kind === "valid_v1";
		if (cValid) {
			// Row 4a: Roll forward!
			const aValid = A !== null && this.#inspectGenerationManifest(serverId, A).kind === "valid_v1";
			if (aValid) {
				if (prev !== A) {
					atomicFlipSymlink(prevLink, A);
					this.#options.onAfterPromoteMutation?.("row4a_flip_previous");
				}
				unlinkIfExists(promoteFile);
				this.#options.onAfterPromoteMutation?.("row4a_delete_journal");
			} else {
				// Delete `.promote.json` FIRST (atomic exit to Row 1), then clean invalid/duplicate `previous`!
				unlinkIfExists(promoteFile);
				this.#options.onAfterPromoteMutation?.("row4a_no_a_delete_journal");
				const livePrev = readSymlinkTargetName(prevLink);
				if (livePrev !== null) {
					const lpInfo = this.#inspectGenerationManifest(serverId, livePrev);
					if (lpInfo.kind !== "future" && (livePrev === C || lpInfo.kind !== "valid_v1")) {
						unlinkIfExists(prevLink);
						this.#options.onAfterPromoteMutation?.("row4a_no_a_unlink_previous");
					}
				}
			}
			this.#recoveryStates.set(serverId, hasCorruptLease ? "corrupt" : "ready");
			if (!hasCorruptLease) {
				await this.#sweepUnreferencedAndTrashInLock(serverId);
			}
			return;
		}

		// Row 4b: C fails validation -> Roll back, strictly restoring `previous` BEFORE `current`!
		if (A === null) {
			// First install rollback: unlink current -> delete journal
			unlinkIfExists(curLink);
			this.#options.onAfterPromoteMutation?.("row4b_first_unlink_current");
			unlinkIfExists(promoteFile);
			this.#options.onAfterPromoteMutation?.("row4b_first_delete_journal");
			this.#recoveryStates.set(serverId, hasCorruptLease ? "corrupt" : "ready");
			if (!hasCorruptLease) {
				await this.#sweepUnreferencedAndTrashInLock(serverId);
			}
			return;
		}

		const aValid = this.#inspectGenerationManifest(serverId, A).kind === "valid_v1";
		if (!aValid) {
			// Both C and A invalid -> corrupt!
			this.#recoveryStates.set(serverId, "corrupt");
			return;
		}

		// Step 1: Restore `previous` FIRST (`(C, A) -> (C, B) in S`)!
		if (prev !== B) {
			if (B === null) unlinkIfExists(prevLink);
			else atomicFlipSymlink(prevLink, B);
			this.#options.onAfterPromoteMutation?.("row4b_restore_previous");
		}
		// Step 2: Restore `current` SECOND (`(C, B) -> (A, B) in S`)!
		atomicFlipSymlink(curLink, A);
		this.#options.onAfterPromoteMutation?.("row4b_restore_current");
		// Step 3: Delete `.promote.json`
		unlinkIfExists(promoteFile);
		this.#options.onAfterPromoteMutation?.("row4b_delete_journal");

		this.#recoveryStates.set(serverId, hasCorruptLease ? "corrupt" : "ready");
		if (!hasCorruptLease) {
			await this.#sweepUnreferencedAndTrashInLock(serverId);
		}
	}

	#parseValidV1Journal(raw: unknown): LspPromoteJournal | undefined {
		if (!isRecord(raw) || raw.journalVersion !== 1) return undefined;
		const priorCurrent = raw.priorCurrent;
		const nextCurrent = raw.nextCurrent;
		const priorPrevious = raw.priorPrevious;
		if (priorCurrent !== null && !isSafeSingleSegment(priorCurrent)) return undefined;
		if (!isSafeSingleSegment(nextCurrent)) return undefined;
		if (priorPrevious !== null && !isSafeSingleSegment(priorPrevious)) return undefined;
		if (nextCurrent === priorCurrent) return undefined;
		return { journalVersion: 1, priorCurrent, nextCurrent, priorPrevious };
	}

	#inspectGenerationManifest(
		serverId: string,
		genDirName: string,
	): { kind: "valid_v1"; manifest: LspReadyManifest } | { kind: "future"; version: number } | { kind: "invalid" } {
		const genDir = join(this.#serverDir(serverId), genDirName);
		const manifestPath = join(genDir, ".pika-ready.json");
		if (!existsSync(manifestPath)) return { kind: "invalid" };
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
		} catch {
			return { kind: "invalid" };
		}
		if (!isRecord(parsed) || typeof parsed.manifestVersion !== "number") return { kind: "invalid" };
		if (parsed.manifestVersion > 1) {
			return { kind: "future", version: parsed.manifestVersion };
		}
		if (parsed.manifestVersion !== 1) return { kind: "invalid" };
		if (
			parsed.serverId !== serverId ||
			typeof parsed.version !== "string" ||
			typeof parsed.integrityHash !== "string" ||
			!isRecord(parsed.launch) ||
			(parsed.launch.kind !== "node" && parsed.launch.kind !== "binary") ||
			typeof parsed.launch.relEntry !== "string" ||
			!Array.isArray(parsed.launch.args) ||
			!Array.isArray(parsed.stdlibRelPaths)
		) {
			return { kind: "invalid" };
		}
		const entryAbs = resolve(genDir, parsed.launch.relEntry);
		if (!inside(entryAbs, genDir) || !existsSync(entryAbs)) return { kind: "invalid" };
		return { kind: "valid_v1", manifest: parsed as unknown as LspReadyManifest };
	}

	/** True when `current` OR `previous` points to a `manifestVersion > 1` generation. */
	hasFutureReferencedGeneration(serverId: string): boolean {
		const sDir = this.#serverDir(serverId);
		if (!existsSync(sDir)) return false;
		const cur = readSymlinkTargetName(join(sDir, "current"));
		const prev = readSymlinkTargetName(join(sDir, "previous"));
		if (cur && this.#inspectGenerationManifest(serverId, cur).kind === "future") return true;
		if (prev && this.#inspectGenerationManifest(serverId, prev).kind === "future") return true;
		return false;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Managed Server Resolution & Non-Locking Leases (`LspInstallerBridge`)

	resolveManagedServer(serverId: string): ManagedServerResolution | undefined {
		const state = this.#recoveryStates.get(serverId);
		if (state !== "ready") return undefined;

		const sDir = this.#serverDir(serverId);
		const cur = readSymlinkTargetName(join(sDir, "current"));
		const prev = readSymlinkTargetName(join(sDir, "previous"));

		let selectedGen: string | undefined;
		let manifest: LspReadyManifest | undefined;
		let updateAvailable = false;

		if (cur) {
			const curInfo = this.#inspectGenerationManifest(serverId, cur);
			if (curInfo.kind === "valid_v1") {
				selectedGen = cur;
				manifest = curInfo.manifest;
			} else if (curInfo.kind === "future") {
				// `N+1 -> N` fallback: leave `current` untouched, run valid v1 `previous` read-only with `updateAvailable: true`!
				if (prev) {
					const prevInfo = this.#inspectGenerationManifest(serverId, prev);
					if (prevInfo.kind === "valid_v1") {
						selectedGen = prev;
						manifest = prevInfo.manifest;
						updateAvailable = true;
					}
				}
			}
		}

		if (!selectedGen || !manifest) return undefined;
		const genDir = resolveRealPathForPolicy(join(sDir, selectedGen));
		const entryPath = resolve(genDir, manifest.launch.relEntry);
		const stdlibRoots: string[] = [];
		for (const rel of manifest.stdlibRelPaths) {
			const abs = resolve(genDir, rel);
			if (inside(abs, genDir) && existsSync(abs)) {
				stdlibRoots.push(resolveRealPathForPolicy(abs));
			}
		}
		return {
			entryPath,
			args: manifest.launch.args,
			version: manifest.version,
			...(manifest.sdkVersion ? { sdkVersion: manifest.sdkVersion } : {}),
			...(updateAvailable ? { updateAvailable: true } : {}),
			generationId: selectedGen,
			stdlibRoots,
		};
	}

	getInstalledVersion(serverId: string): string | undefined {
		return this.resolveManagedServer(serverId)?.version;
	}

	getReadableManagedRoots(): Array<{ root: string; generationId: string }> {
		const out: Array<{ root: string; generationId: string }> = [];
		for (const spec of LSP_CATALOG) {
			const resolved = this.resolveManagedServer(spec.serverId);
			if (resolved) {
				for (const root of resolved.stdlibRoots) {
					out.push({ root, generationId: resolved.generationId });
				}
			}
		}
		return out;
	}

	acquireReadLease(canonicalPath: string): { generationId?: string; release(): void } | undefined {
		const toolsReal = resolveRealPathForPolicy(this.#toolsDir());
		if (!inside(canonicalPath, toolsReal)) return undefined;
		for (const spec of LSP_CATALOG) {
			const sDir = resolveRealPathForPolicy(this.#serverDir(spec.serverId));
			if (!inside(canonicalPath, sDir)) continue;
			const rel = canonicalPath.slice(sDir.length + 1);
			const genDirName = rel.split("/")[0];
			if (!genDirName || !isSafeSingleSegment(genDirName) || genDirName.startsWith(".")) continue;
			const leaseKey = `${spec.serverId}\0${genDirName}`;
			this.#inMemoryGenLeases.set(leaseKey, (this.#inMemoryGenLeases.get(leaseKey) ?? 0) + 1);
			let released = false;
			return {
				generationId: genDirName,
				release: () => {
					if (released) return;
					released = true;
					this.#releaseInMemoryGenLeaseSync(spec.serverId, genDirName);
				},
			};
		}
		return undefined;
	}

	async acquireProcessLease(target: {
		serverId: string;
		targetKind: "generation" | "stage";
		targetDirName: string;
	}): Promise<LspProcessLease> {
		const { serverId, targetKind, targetDirName } = target;
		const leaseId = randomBytes(8).toString("hex");
		const leaseFileName = `v1-${this.#hostBootHash}-${leaseId}.json`;
		const leaseFilePath = join(this.#leasesDir(serverId), leaseFileName);

		const leaseData: LspDurableLeaseFile = {
			leaseVersion: 1,
			leaseId,
			serverId,
			targetKind,
			targetDirName,
			hostBootHash: this.#hostBootHash,
			pidNsId: this.#pidNsId,
			daemonBootId: this.#daemonBootId,
			daemonPid: process.pid,
			watchdogPid: null,
			pgid: null,
			leaderStartTime: null,
			state: "launching",
			createdAt: this.#now(),
		};

		await this.#withServerLock(serverId, async () => {
			mkdirSync(this.#leasesDir(serverId), { recursive: true, mode: 0o700 });
			writeAtomic(leaseFilePath, `${JSON.stringify(leaseData)}\n`, 0o600);
			if (targetKind === "generation") {
				const leaseKey = `${serverId}\0${targetDirName}`;
				this.#inMemoryGenLeases.set(leaseKey, (this.#inMemoryGenLeases.get(leaseKey) ?? 0) + 1);
			}
		});

		let currentMeta: LspDurableLeaseFile = { ...leaseData };
		let released = false;
		return {
			leaseId,
			leaseFilePath,
			updateMeta: (patch: Record<string, unknown>) => {
				if (released) return;
				currentMeta = { ...currentMeta, ...patch } as LspDurableLeaseFile;
				try {
					writeAtomic(leaseFilePath, `${JSON.stringify(currentMeta)}\n`, 0o600);
				} catch {
					// Best-effort metadata update
				}
			},
			// Non-locking synchronous release (NEVER acquires `serverLocks`!)
			release: () => {
				if (released) return;
				released = true;
				unlinkIfExists(leaseFilePath);
				if (targetKind === "generation") {
					this.#releaseInMemoryGenLeaseSync(serverId, targetDirName);
				} else {
					setImmediate(() => {
						void this.#scheduleDeferredGc(serverId);
					});
				}
			},
		};
	}

	/** Synchronous non-locking refcount decrement + waiter notification + async deferred GC dispatch. */
	#releaseInMemoryGenLeaseSync(serverId: string, genDirName: string): void {
		const leaseKey = `${serverId}\0${genDirName}`;
		const next = Math.max(0, (this.#inMemoryGenLeases.get(leaseKey) ?? 1) - 1);
		if (next === 0) {
			this.#inMemoryGenLeases.delete(leaseKey);
			const waiters = this.#genLeaseWaiters.get(leaseKey);
			if (waiters) {
				this.#genLeaseWaiters.delete(leaseKey);
				for (const w of waiters) w();
			}
			setImmediate(() => {
				void this.#scheduleDeferredGc(serverId);
			});
		} else {
			this.#inMemoryGenLeases.set(leaseKey, next);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Install, Cancel, Uninstall, & Memory Pressure Preemption

	async install(peer: Peer, serverId: string): Promise<LspInstallResult> {
		await this.ready;
		if (this.#disposed) throw new NodeError("exited", "daemon shutting down");
		if (!this.#options.isPeerRegistered(peer) || peer.closed) {
			throw new NodeError("forbidden", "lsp.install requires a live authenticated peer");
		}

		const spec = findLspSpecById(serverId);
		if (!spec || !spec.installSupported) {
			throw new NodeError("unsupported", `automatic installation is not supported for ${serverId}`);
		}

		const recState = this.#recoveryStates.get(serverId) ?? "recovery_pending";
		if (recState === "recovery_pending") {
			throw new NodeError("busy", `LSP recovery pending for ${serverId}`);
		}
		if (recState === "unsupported_future" || this.hasFutureReferencedGeneration(serverId)) {
			throw new NodeError("unsupported", `cannot install ${serverId} while future manifest state is present`);
		}
		if (recState === "corrupt") {
			throw new NodeError("conflict", `LSP state for ${serverId} is corrupt; run lsp.uninstall first`);
		}

		// Global `max 1` install admission (including live / 10-min unresolved-stage leases across ALL serverIds!)
		if (this.#activeInstall) {
			if (this.#activeInstall.serverId === serverId) {
				return { serverId, state: "installing" };
			}
			throw new NodeError("busy", `another LSP install (${this.#activeInstall.serverId}) is already in progress`);
		}
		if (this.#hasBlockingStageLease()) {
			throw new NodeError("busy", "a prior LSP installation stage is still quarantined");
		}

		// Check lockfile snapshot
		const snapshot = this.#lockfileSnapshots.get(serverId);
		if (!snapshot) {
			throw new NodeError("unsupported", `no bundled lockfile snapshot available for ${serverId}`);
		}

		// Fast path: if `current` ALREADY matches (version, integrityHash) and is valid v1, return no-op!
		const existing = this.resolveManagedServer(serverId);
		if (existing && !existing.updateAvailable) {
			const curInfo = this.#inspectGenerationManifest(serverId, existing.generationId);
			if (
				curInfo.kind === "valid_v1" &&
				curInfo.manifest.version === spec.pinnedVersion &&
				curInfo.manifest.integrityHash === snapshot.integrityHash
			) {
				return { serverId, state: "ready", version: spec.pinnedVersion };
			}
		}

		// Check if valid `previous` ALREADY matches target (version, integrityHash) -> skip download & promote `previous`!
		const sDir = this.#serverDir(serverId);
		const prevName = readSymlinkTargetName(join(sDir, "previous"));
		const curName = readSymlinkTargetName(join(sDir, "current"));
		if (prevName && prevName !== curName) {
			const prevInfo = this.#inspectGenerationManifest(serverId, prevName);
			if (
				prevInfo.kind === "valid_v1" &&
				prevInfo.manifest.version === spec.pinnedVersion &&
				prevInfo.manifest.integrityHash === snapshot.integrityHash
			) {
				const initiator = this.#captureInitiator(peer);
				await this.#promoteGenerationInLock(serverId, prevName, initiator);
				return { serverId, state: "ready", version: spec.pinnedVersion };
			}
		}

		// Check npm availability BEFORE reserving memory / creating stage dir!
		const npmCmd = await this.#resolveNpmCommand(spec);
		if (!npmCmd) {
			this.#options.broadcastState({
				type: "lsp.state",
				serverId,
				state: "npm_unavailable",
				error: "npm is not available on this host",
			});
			return { serverId, state: "npm_unavailable" };
		}

		// Acquire 512 MiB MemoryBudget reservation
		const mem = await this.#options.memoryBudget.admitOptionalReservation(INSTALL_RESERVE_BYTES, {
			headroomBytes: INSTALL_HEADROOM_BYTES,
			maxAgeMs: 2_000,
			timeoutMs: 1_000,
		});
		if (!mem.ok) {
			throw new NodeError("busy", "insufficient available memory for LSP installation");
		}

		const initiator = this.#captureInitiator(peer);
		const job: ActiveInstallJob = {
			serverId,
			initiator,
			cancelled: false,
			abortController: new AbortController(),
		};
		this.#activeInstall = job;

		this.#options.broadcastState({
			type: "lsp.state",
			serverId,
			state: "installing",
			progress: { phase: "downloading" },
		});

		const run = this.#executeNpmInstallJob(job, spec, snapshot, npmCmd)
			.catch((error) => {
				if (!job.cancelled) {
					const msg = error instanceof Error ? error.message : String(error);
					this.#options.log(`lsp-installer: ${serverId} install failed: ${msg}`);
					this.#options.broadcastState({
						type: "lsp.state",
						serverId,
						state: "missing",
						error: truncateUtf8(redactSecrets(msg), 1_024),
					});
				}
			})
			.finally(() => {
				mem.release();
				if (this.#activeInstall === job) {
					this.#activeInstall = undefined;
				}
			});
		job.donePromise = run;

		return { serverId, state: "installing" };
	}

	/** Returns true while an LSP install job is actively running or promoting. */
	hasActiveInstall(): boolean {
		return this.#activeInstall !== undefined;
	}

	/** Waits for the currently active install job to settle (helpful for tests). */
	async waitForActiveInstall(): Promise<void> {
		if (this.#activeInstall?.donePromise) {
			await this.#activeInstall.donePromise;
		}
	}

	async installCancel(peer: Peer, serverId: string): Promise<LspInstallCancelResult> {
		if (!this.#options.isPeerRegistered(peer) || peer.closed) {
			throw new NodeError("forbidden", "lsp.install_cancel requires a live authenticated peer");
		}
		if (!this.#activeInstall || this.#activeInstall.serverId !== serverId) {
			return { cancelled: false };
		}
		await this.#cancelJob(this.#activeInstall);
		return { cancelled: true };
	}

	async cancelActiveInstallForMemoryPressure(): Promise<boolean> {
		if (!this.#activeInstall) return false;
		await this.#cancelJob(this.#activeInstall);
		return true;
	}

	async #cancelJob(job: ActiveInstallJob): Promise<void> {
		job.cancelled = true;
		job.abortController.abort();
		if (job.activeWatchdogPipe) {
			try {
				job.activeWatchdogPipe.end();
				job.activeWatchdogPipe.destroy();
			} catch {
				// Ignore
			}
		} else if (job.activePgid) {
			await terminateProcessGroup(job.activePgid, 800);
		}
		if (job.donePromise) {
			await job.donePromise.catch(() => {});
		}
	}

	/**
	 * Strict future-safe, lock-continuous, & quarantine-aware `lsp.uninstall` (RFC-011 §4.2.2 #4):
	 * Holds `serverLocks.get(serverId)` continuously through the entire uninstall including the `<= 2 s`
	 * `lsp.read_target` wait (never deadlocking because lease releases are synchronous & non-locking!).
	 */
	async uninstall(peer: Peer, serverId: string, forceClearQuarantine = false): Promise<LspUninstallResult> {
		if (!this.#options.isPeerRegistered(peer) || peer.closed) {
			throw new NodeError("forbidden", "lsp.uninstall requires a live authenticated peer");
		}
		if (!findLspSpecById(serverId)) {
			throw new NodeError("not_found", `unknown LSP server ${serverId}`);
		}

		// Cancel active install for this serverId first (even before serverLocks if it's waiting to enter lock for promotion!)
		if (this.#activeInstall?.serverId === serverId) {
			await this.#cancelJob(this.#activeInstall);
		}

		return await this.#withServerLock<LspUninstallResult>(serverId, async () => {
			// If recovery_pending, run single-server future-first classification + recovery inside serverLocks FIRST!
			if (this.#recoveryStates.get(serverId) === "recovery_pending") {
				await this.#recoverServerInLock(serverId);
			}

			// Future-first absolute refusal (even when `forceClearQuarantine === true`!)
			if (this.#recoveryStates.get(serverId) === "unsupported_future" || this.hasFutureReferencedGeneration(serverId)) {
				return { removed: false, reason: "unsupported_future_state" };
			}

			// Stop all running servers of `serverId` (safe inside serverLocks because LspProcessLease.release() is non-locking!)
			await this.#options.stopServersForId(serverId);

			const sDir = this.#serverDir(serverId);
			if (!existsSync(sDir)) {
				if (this.#recoveryStates.get(serverId) === "corrupt") {
					this.#recoveryStates.set(serverId, "ready");
				}
				return { removed: true };
			}

			// Remove any corrupt v1 `.promote.json`, then unlink `previous` FIRST then `current`!
			unlinkIfExists(this.#promotePath(serverId));
			unlinkIfExists(join(sDir, "previous"));
			unlinkIfExists(join(sDir, "current"));

			// Wait up to `2 s` for active in-memory `lsp.read_target` leases while STILL holding `serverLocks`!
			await this.#waitForInMemoryLeasesToDrain(serverId, READ_LEASE_UNINSTALL_WAIT_MS);

			// Re-check surviving prior-daemon / quarantined v1 leases
			let survivingLeases = this.#quarantinedLeases.get(serverId) ?? [];
			let quarantineReason: string | undefined;

			if (survivingLeases.length > 0) {
				if (forceClearQuarantine) {
					// Explicit admin override: unlink ALL prior-daemon / corrupt V1_LEASE_RE & stray corrupt files
					// (NEVER touching non-V1 future files or active in-process daemonBootId leases!).
					for (const rec of survivingLeases) {
						if (!FUTURE_LEASE_RE.test(rec.fileName)) {
							unlinkIfExists(rec.filePath);
						}
					}
					this.#quarantinedLeases.set(serverId, []);
					this.#clearedStageFences.add(serverId);
					survivingLeases = [];
				} else {
					const hasCorrupt = survivingLeases.some((q) => q.corrupt);
					quarantineReason = hasCorrupt ? "corrupt_lease_quarantined" : "lease_quarantined";
				}
			}

			const hasCorruptLease = survivingLeases.some((q) => q.corrupt);

			// Unconditional `"corrupt"` recovery reset whenever zero corrupt `v1` leases remain!
			if (!hasCorruptLease && this.#recoveryStates.get(serverId) === "corrupt") {
				this.#recoveryStates.set(serverId, "ready");
			}

			// Sweep unleased, non-quarantined generations & `.stage/<serverId>-*` dirs (unless corrupt lease exists)
			let deferredCleanup = false;
			if (hasCorruptLease) {
				deferredCleanup = true;
			} else {
				const sweepResult = await this.#sweepUnreferencedAndTrashInLock(serverId);
				deferredCleanup = sweepResult.deferredAny;
			}

			this.#options.broadcastState({
				type: "lsp.state",
				serverId,
				state: "missing",
			});

			return {
				removed: true,
				...(deferredCleanup ? { deferredCleanup: true } : {}),
				...(quarantineReason ? { reason: quarantineReason } : {}),
			};
		});
	}

	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		clearInterval(this.#maintenanceTimer);
		if (this.#activeInstall) {
			await this.#cancelJob(this.#activeInstall).catch(() => {});
		}
		this.#allowlist.close();
	}

	// -----------------------------------------------------------------------------------------------------------
	// Install Execution Pipeline (`npm ci --ignore-scripts` -> Smoke Probe -> Exclusive Gen Dir -> Promotion)

	#captureInitiator(peer: Peer): ActiveInstallJob["initiator"] {
		if (peer.clientFingerprint === "local-socket-admin") {
			return { kind: "local_socket" };
		}
		return { kind: "remote_client", fingerprint: peer.clientFingerprint ?? "" };
	}

	async #resolveNpmCommand(
		spec: LspServerSpec,
	): Promise<{ command: string; argsPrefix: string[]; env?: Record<string, string> } | undefined> {
		if (this.#options.npmCommandOverride) {
			const res = this.#options.npmCommandOverride("", spec);
			if (!res) return undefined;
			return { command: res.command, argsPrefix: res.args, env: res.env };
		}

		// 1. Locate npm-cli.js relative to `process.execPath` first
		const execDir = dirname(process.execPath);
		const prefixDir = dirname(execDir);
		const candidates = [
			join(prefixDir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
			join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
		];
		for (const cand of candidates) {
			if (existsSync(cand)) {
				return { command: process.execPath, argsPrefix: [cand] };
			}
		}

		// 2. Fallback to decoy-filtered `npm` binary on augmented PATH
		const rawRoots = await this.#options.rawWorkspaceRoots();
		const npmBin = resolveTrustedHostBinary(["npm"], {
			rawWorkspaceRoots: rawRoots,
			userHome: this.#options.userHome,
		});
		if (npmBin) {
			return { command: npmBin, argsPrefix: [] };
		}
		return undefined;
	}

	async #executeNpmInstallJob(
		job: ActiveInstallJob,
		spec: LspServerSpec,
		snapshot: { packageJson: string; packageLockJson: string; integrityHash: string },
		npmCmd: { command: string; argsPrefix: string[]; env?: Record<string, string> },
	): Promise<void> {
		const stageRoot = this.#stageRootDir();
		mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
		const stageDirName = `${spec.serverId}-${randomBytes(6).toString("hex")}`;
		const stageDir = join(stageRoot, stageDirName);
		mkdirSync(stageDir, { recursive: true, mode: 0o700 });
		job.stageDirName = stageDirName;
		this.#activeStageDirs.add(stageDirName);

		let movedToDest = false;
		try {
			writeAtomic(join(stageDir, "package.json"), snapshot.packageJson, 0o600);
			writeAtomic(join(stageDir, "package-lock.json"), snapshot.packageLockJson, 0o600);

			if (job.cancelled) return;

			// Step 1: Run `npm ci --ignore-scripts --no-audit --no-fund --cache <stage>/.npm-cache` with dedicated stage lease + watchdog!
			const customNpm = this.#options.npmCommandOverride?.(stageDir, spec);
			const cmd = customNpm ? customNpm.command : npmCmd.command;
			const args = customNpm
				? customNpm.args
				: [
						...npmCmd.argsPrefix,
						"ci",
						"--ignore-scripts",
						"--no-audit",
						"--no-fund",
						"--cache",
						join(stageDir, ".npm-cache"),
					];

			const npmLease = await this.acquireProcessLease({
				serverId: spec.serverId,
				targetKind: "stage",
				targetDirName: stageDirName,
			});
			try {
				await this.#runDetachedStageProcess(
					job,
					cmd,
					args,
					stageDir,
					npmLease,
					{
						...(npmCmd.env ?? {}),
						...(customNpm?.env ?? {}),
						npm_config_ignore_scripts: "true",
					},
					this.#options.npmTimeoutMs ?? NPM_INSTALL_TIMEOUT_MS,
				);
			} finally {
				npmLease.release();
			}

			if (job.cancelled) return;

			// Delete `<stage>/.npm-cache` before smoke probe & promotion!
			rmSync(join(stageDir, ".npm-cache"), { recursive: true, force: true });

			const relEntry = spec.managedEntryRelPath;
			if (!relEntry) throw new NodeError("unsupported", `no managedEntryRelPath for ${spec.serverId}`);
			const entryAbs = resolve(stageDir, relEntry);
			if (!inside(entryAbs, stageDir) || !existsSync(entryAbs)) {
				throw new NodeError("io", `managed entry not found after npm ci: ${relEntry}`);
			}

			// Step 2: Complete `initialize -> initialized -> shutdown -> exit` smoke probe (`<= 15 s`, `cwd: .empty-cwd`)!
			this.#options.broadcastState({
				type: "lsp.state",
				serverId: spec.serverId,
				state: "installing",
				progress: { phase: "verifying" },
			});
			const probeLease = await this.acquireProcessLease({
				serverId: spec.serverId,
				targetKind: "stage",
				targetDirName: stageDirName,
			});
			try {
				await this.#runSmokeProbe(job, spec, entryAbs, probeLease);
			} finally {
				probeLease.release();
			}

			if (job.cancelled) return;

			// Step 3: Write `.pika-ready.json` STRICTLY AFTER smoke probe passes!
			const stdlibRelPaths = spec.managedStdlibRelPaths.filter((rel) => existsSync(resolve(stageDir, rel)));
			const manifest: LspReadyManifest = {
				manifestVersion: 1,
				serverId: spec.serverId,
				version: spec.pinnedVersion,
				...(spec.sdkVersion ? { sdkVersion: spec.sdkVersion } : {}),
				integrityHash: snapshot.integrityHash,
				platform: process.platform,
				arch: process.arch,
				launch: { kind: "node", relEntry, args: [...spec.hostArgs] },
				stdlibRelPaths,
				smokeProbedAt: this.#now(),
			};
			writeAtomic(join(stageDir, ".pika-ready.json"), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);

			// Step 4: Exclusively allocate unique physical gen dir `<ver>-<hash8>-<id6>` & promote atomically inside `serverLocks`!
			const hash8 = snapshot.integrityHash.slice(0, 8);
			await this.#withServerLock(spec.serverId, async () => {
				if (job.cancelled || this.#disposed) return;
				this.#verifyInMutexInstallAuthz(spec.serverId, job.initiator);

				const sDir = this.#serverDir(spec.serverId);
				mkdirSync(sDir, { recursive: true, mode: 0o700 });
				const genDirName = await this.#allocateExclusiveGenDir(sDir, spec.pinnedVersion, hash8);
				const destDir = join(sDir, genDirName);
				try {
					// On POSIX, rename(stageDir, emptyDestDir) atomically replaces empty placeholder directory!
					await rename(stageDir, destDir);
					movedToDest = true;
				} catch (err) {
					rmSync(destDir, { recursive: true, force: true });
					throw err;
				}

				await this.#promoteGenerationAlreadyLocked(spec.serverId, genDirName);
			});

			if (!job.cancelled && movedToDest) {
				this.#options.clearStickyCrashForServerId(spec.serverId);
				this.#options.broadcastState({
					type: "lsp.state",
					serverId: spec.serverId,
					state: "stopped",
					source: "managed",
					version: sanitizeOptionalLabel(spec.pinnedVersion, 64),
					...(spec.sdkVersion ? { sdkVersion: sanitizeOptionalLabel(spec.sdkVersion, 64) } : {}),
				});
			}
		} finally {
			this.#activeStageDirs.delete(stageDirName);
			if (!movedToDest && existsSync(stageDir)) {
				await this.#safeTrashAndDelete(spec.serverId, stageDir).catch(() => {});
			}
		}
	}

	async #allocateExclusiveGenDir(serverDir: string, version: string, hash8: string): Promise<string> {
		for (let attempt = 0; attempt < 8; attempt++) {
			const id6 = this.#options.installIdGenerator
				? this.#options.installIdGenerator()
				: randomBytes(4).toString("hex").slice(0, 6);
			const dirName = `${version}-${hash8}-${id6}`;
			const full = join(serverDir, dirName);
			try {
				await mkdir(full, { mode: 0o700 });
				return dirName;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw err;
			}
		}
		throw new NodeError("conflict", "failed to allocate exclusive generation directory after 8 attempts");
	}

	#verifyInMutexInstallAuthz(serverId: string, initiator: ActiveInstallJob["initiator"]): void {
		if (this.#recoveryStates.get(serverId) !== "ready") {
			throw new NodeError("conflict", `LSP recovery state for ${serverId} is not ready`);
		}
		if (this.hasFutureReferencedGeneration(serverId)) {
			throw new NodeError("unsupported", `future manifest generation referenced for ${serverId}`);
		}
		if (initiator.kind === "local_socket") return;

		// Forced in-mutex `Allowlist.reload(true)` bypassing `#CHECK_INTERVAL_MS = 250 ms`!
		this.#allowlist.reload(true);
		if (this.#allowlist.error || !this.#allowlist.has(initiator.fingerprint)) {
			throw new NodeError("forbidden", "client authorization revoked before LSP promotion");
		}
	}

	async #promoteGenerationInLock(
		serverId: string,
		nextGenDirName: string,
		initiator: ActiveInstallJob["initiator"],
	): Promise<void> {
		await this.#withServerLock(serverId, async () => {
			this.#verifyInMutexInstallAuthz(serverId, initiator);
			await this.#promoteGenerationAlreadyLocked(serverId, nextGenDirName);
		});
	}

	async #promoteGenerationAlreadyLocked(serverId: string, C: string): Promise<void> {
		const sDir = this.#serverDir(serverId);
		const curLink = join(sDir, "current");
		const prevLink = join(sDir, "previous");
		const promoteFile = this.#promotePath(serverId);

		const A = readSymlinkTargetName(curLink);
		const B = readSymlinkTargetName(prevLink);
		if (C === A) return;

		const journal: LspPromoteJournal = {
			journalVersion: 1,
			priorCurrent: A,
			nextCurrent: C,
			priorPrevious: B,
		};
		writeAtomic(promoteFile, `${JSON.stringify(journal, null, 2)}\n`, 0o600);
		this.#options.onAfterPromoteMutation?.("forward_write_journal");

		// Flip `current -> C` FIRST
		atomicFlipSymlink(curLink, C);
		this.#options.onAfterPromoteMutation?.("forward_flip_current");

		// Validate A before flipping `previous -> A` (matching Row 4a!)
		const aValid = A !== null && this.#inspectGenerationManifest(serverId, A).kind === "valid_v1";
		if (aValid) {
			atomicFlipSymlink(prevLink, A);
			this.#options.onAfterPromoteMutation?.("forward_flip_previous");
			unlinkIfExists(promoteFile);
			this.#options.onAfterPromoteMutation?.("forward_delete_journal");
		} else {
			unlinkIfExists(promoteFile);
			this.#options.onAfterPromoteMutation?.("forward_no_a_delete_journal");
			const livePrev = readSymlinkTargetName(prevLink);
			if (livePrev !== null) {
				const lpInfo = this.#inspectGenerationManifest(serverId, livePrev);
				if (lpInfo.kind !== "future" && (livePrev === C || lpInfo.kind !== "valid_v1")) {
					unlinkIfExists(prevLink);
				}
			}
		}

		// Sweep any unleased displaced generations
		await this.#sweepUnreferencedAndTrashInLock(serverId);
	}

	async #runDetachedStageProcess(
		job: ActiveInstallJob,
		command: string,
		args: string[],
		cwd: string,
		lease: LspProcessLease,
		extraEnv: Record<string, string>,
		timeoutMs: number,
	): Promise<void> {
		const { path: watchdogPath, emptyCwd } = this.#options.getWatchdogInfo();
		const env = buildSanitizedLspEnv(process.env, {
			userHome: this.#options.userHome,
			extraEnv: { ...extraEnv, PIKA_LSP_LEASE: lease.leaseId },
		});

		const child = spawn(command, args, {
			detached: true,
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (!child.pid) {
			throw new NodeError("io", `failed to spawn ${command}`);
		}
		const pgid = child.pid;
		job.activeChild = child;
		job.activePgid = pgid;
		lease.updateMeta?.({ pgid, watchdogPid: null, state: "running" });

		const wd = spawn(
			process.execPath,
			[
				watchdogPath,
				"--pgid",
				String(pgid),
				"--lease-id",
				lease.leaseId,
				...(lease.leaseFilePath ? ["--lease-file", lease.leaseFilePath] : []),
			],
			{ detached: true, cwd: emptyCwd, stdio: ["ignore", "ignore", "ignore", "pipe"] },
		);
		wd.unref?.();
		const wdPipe = wd.stdio[3] as Writable | null;
		wdPipe?.on("error", () => {});
		job.activeWatchdogPipe = wdPipe ?? undefined;
		if (wd.pid) lease.updateMeta?.({ watchdogPid: wd.pid });

		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 4_096) stderr += chunk.toString("utf8");
		});

		try {
			await new Promise<void>((resolveProc, rejectProc) => {
				let done = false;
				const finish = (err?: Error) => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					if (err) rejectProc(err);
					else resolveProc();
				};
				const timer = setTimeout(() => {
					finish(new NodeError("io", `LSP install process timed out after ${timeoutMs} ms`));
				}, timeoutMs);
				timer.unref?.();
				child.once("error", (err) => finish(err));
				child.once("exit", (code, signal) => {
					if (job.cancelled) finish(new NodeError("exited", "LSP install cancelled"));
					else if (code === 0) finish();
					else finish(new NodeError("io", `LSP install exited (code=${code}, signal=${signal}): ${stderr.slice(-512).trim()}`));
				});
			});
		} finally {
			job.activeChild = undefined;
			job.activePgid = undefined;
			job.activeWatchdogPipe = undefined;
			if (wdPipe) {
				try {
					wdPipe.end();
					wdPipe.destroy();
				} catch {
					// Ignore
				}
			}
			await terminateProcessGroup(pgid, 800);
		}
	}

	/** Runs candidate through complete `initialize -> initialized -> shutdown -> exit` handshake (`<= 15 s`). */
	async #runSmokeProbe(
		job: ActiveInstallJob,
		spec: LspServerSpec,
		entryAbs: string,
		lease: LspProcessLease,
	): Promise<void> {
		const { path: watchdogPath, emptyCwd } = this.#options.getWatchdogInfo();
		const timeoutMs = this.#options.smokeProbeTimeoutMs ?? SMOKE_PROBE_TIMEOUT_MS;
		const env = buildSanitizedLspEnv(process.env, {
			userHome: this.#options.userHome,
			extraEnv: { PIKA_LSP_LEASE: lease.leaseId },
		});

		const child = spawn(process.execPath, [entryAbs, ...spec.hostArgs], {
			detached: true,
			cwd: emptyCwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		if (!child.pid) {
			throw new NodeError("io", "failed to spawn LSP smoke probe");
		}
		const pgid = child.pid;
		job.activeChild = child;
		job.activePgid = pgid;
		lease.updateMeta?.({ pgid, watchdogPid: null, state: "running" });

		const wd = spawn(
			process.execPath,
			[
				watchdogPath,
				"--pgid",
				String(pgid),
				"--lease-id",
				lease.leaseId,
				...(lease.leaseFilePath ? ["--lease-file", lease.leaseFilePath] : []),
			],
			{ detached: true, cwd: emptyCwd, stdio: ["ignore", "ignore", "ignore", "pipe"] },
		);
		wd.unref?.();
		const wdPipe = wd.stdio[3] as Writable | null;
		wdPipe?.on("error", () => {});
		job.activeWatchdogPipe = wdPipe ?? undefined;
		if (wd.pid) lease.updateMeta?.({ watchdogPid: wd.pid });

		let parser: LspFrameParser | undefined;
		try {
			await new Promise<void>((resolveProbe, rejectProbe) => {
				let settled = false;
				let phase: "init" | "shutdown" | "exit" = "init";
				const finish = (err?: Error) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					parser?.dispose();
					if (err) rejectProbe(err);
					else resolveProbe();
				};
				const timer = setTimeout(() => {
					finish(new NodeError("io", `LSP smoke probe timed out after ${timeoutMs} ms (phase=${phase})`));
				}, timeoutMs);
				timer.unref?.();

				parser = new LspFrameParser({
					onMessage: (raw) => {
						if (!isRecord(raw)) return;
						// Answer any server requests cleanly during probe
						if (typeof raw.method === "string" && raw.id !== undefined && raw.id !== null) {
							child.stdin?.write(encodeLspFrame({ jsonrpc: "2.0", id: raw.id, result: null }));
							return;
						}
						if (phase === "init" && raw.id === 1) {
							if ("error" in raw && raw.error) {
								finish(new NodeError("io", "LSP smoke probe initialize returned error"));
								return;
							}
							if (!isRecord(raw.result) || !isRecord(raw.result.capabilities)) {
								finish(new NodeError("io", "LSP smoke probe initialize missing capabilities"));
								return;
							}
							phase = "shutdown";
							child.stdin?.write(encodeLspFrame({ jsonrpc: "2.0", method: "initialized", params: {} }));
							child.stdin?.write(encodeLspFrame({ jsonrpc: "2.0", id: 2, method: "shutdown", params: null }));
						} else if (phase === "shutdown" && raw.id === 2) {
							phase = "exit";
							child.stdin?.write(encodeLspFrame({ jsonrpc: "2.0", method: "exit" }));
							child.stdin?.end();
						}
					},
					onSkippedOversized: () => finish(new NodeError("io", "LSP smoke probe emitted oversized frame")),
					onProtocolError: (reason) => finish(new NodeError("io", `LSP smoke probe protocol error: ${reason}`)),
				});

				child.stdout?.on("data", (chunk: Buffer) => parser!.push(chunk));
				child.stdin?.on("error", () => {});
				child.once("error", (err) => finish(err));
				child.once("exit", (code) => {
					if (phase === "exit") {
						finish();
					} else {
						finish(new NodeError("io", `LSP smoke probe exited early in phase=${phase} (code=${code})`));
					}
				});

				const rootUri = pathToFileURL(emptyCwd).href;
				child.stdin?.write(
					encodeLspFrame({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							processId: process.pid,
							rootUri,
							capabilities: { general: { positionEncodings: ["utf-16"] } },
						},
					}),
				);
			});
		} finally {
			job.activeChild = undefined;
			job.activePgid = undefined;
			job.activeWatchdogPipe = undefined;
			if (wdPipe) {
				try {
					wdPipe.end();
					wdPipe.destroy();
				} catch {
					// Ignore
				}
			}
			await terminateProcessGroup(pgid, 800);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// GC, Trash Sweep, & Periodic Lease Re-Probe

	#hasBlockingStageLease(): boolean {
		const now = this.#now();
		for (const [serverId, list] of this.#quarantinedLeases.entries()) {
			if (this.#clearedStageFences.has(serverId)) continue;
			for (const rec of list) {
				if (rec.corrupt) {
					if (now - rec.createdAt < UNRESOLVED_STAGE_FENCE_MS) return true;
					continue;
				}
				if (rec.targetKind !== "stage") continue;
				// Same-boot & same-ns live PGID holds slot indefinitely until dead or forceClearQuarantine;
				// unresolved stage lease (`launching`, cross-ns, unknown hash) holds bounded `10 min` fence!
				if (rec.sameBootAndNs && rec.pgid !== null) {
					return true;
				}
				if (now - rec.createdAt < UNRESOLVED_STAGE_FENCE_MS) {
					return true;
				}
			}
		}
		return false;
	}

	async #waitForInMemoryLeasesToDrain(serverId: string, timeoutMs: number): Promise<void> {
		const prefix = `${serverId}\0`;
		const hasAny = () => {
			for (const [k, count] of this.#inMemoryGenLeases.entries()) {
				if (k.startsWith(prefix) && count > 0) return true;
			}
			return false;
		};
		if (!hasAny()) return;

		await new Promise<void>((resolveWait) => {
			let settled = false;
			const cleanups: Array<() => void> = [];
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				for (const fn of cleanups) fn();
				resolveWait();
			};
			const timer = setTimeout(done, timeoutMs);
			timer.unref?.();

			const onRelease = () => {
				if (!hasAny()) done();
			};
			for (const [k, count] of this.#inMemoryGenLeases.entries()) {
				if (!k.startsWith(prefix) || count <= 0) continue;
				let set = this.#genLeaseWaiters.get(k);
				if (!set) {
					set = new Set();
					this.#genLeaseWaiters.set(k, set);
				}
				set.add(onRelease);
				const captured = set;
				cleanups.push(() => captured.delete(onRelease));
			}
		});
	}

	async #scheduleDeferredGc(serverId: string): Promise<void> {
		if (this.#disposed) return;
		await this.#withServerLock(serverId, async () => {
			if (this.#recoveryStates.get(serverId) !== "ready") return;
			await this.#sweepUnreferencedAndTrashInLock(serverId);
		}).catch(() => {});
	}

	async #sweepUnreferencedAndTrashInLock(serverId: string): Promise<{ deferredAny: boolean }> {
		if (this.#recoveryStates.get(serverId) !== "ready") return { deferredAny: true };
		let deferredAny = false;

		const sDir = this.#serverDir(serverId);
		const pinnedDirs = new Set<string>();
		const cur = readSymlinkTargetName(join(sDir, "current"));
		const prev = readSymlinkTargetName(join(sDir, "previous"));
		if (cur) pinnedDirs.add(cur);
		if (prev) pinnedDirs.add(prev);

		// Also pin any targets in `.promote.json` if present
		const promoteFile = this.#promotePath(serverId);
		if (existsSync(promoteFile)) {
			try {
				const j = JSON.parse(readFileSync(promoteFile, "utf8"));
				if (isRecord(j)) {
					for (const k of ["priorCurrent", "nextCurrent", "priorPrevious"] as const) {
						if (isSafeSingleSegment(j[k])) pinnedDirs.add(j[k]);
					}
				}
			} catch {
				return { deferredAny: true };
			}
		}

		// Pin any durably leased generations / stage dirs
		const quarantined = this.#quarantinedLeases.get(serverId) ?? [];
		if (quarantined.some((q) => q.corrupt)) return { deferredAny: true };
		const quarantinedDirs = new Set<string>();
		for (const q of quarantined) {
			if (q.targetDirName) quarantinedDirs.add(q.targetDirName);
		}
		// Also inspect live `.leases/` on disk for any current-process leases
		const lDir = this.#leasesDir(serverId);
		if (existsSync(lDir)) {
			for (const name of readdirSync(lDir)) {
				if (!V1_LEASE_RE.test(name)) continue;
				try {
					const parsed = JSON.parse(readFileSync(join(lDir, name), "utf8"));
					if (isRecord(parsed) && isSafeSingleSegment(parsed.targetDirName)) {
						quarantinedDirs.add(parsed.targetDirName);
					}
				} catch {
					return { deferredAny: true };
				}
			}
		}

		// Sweep generation dirs under `<serverId>/`
		if (existsSync(sDir)) {
			const futureGens: Array<{ name: string; mtimeMs: number }> = [];
			for (const entry of readdirSync(sDir)) {
				if (entry.startsWith(".") || entry === "current" || entry === "previous") continue;
				const full = join(sDir, entry);
				let st;
				try {
					st = lstatSync(full);
				} catch {
					continue;
				}
				if (!st.isDirectory()) continue;
				if (pinnedDirs.has(entry)) continue;

				const inMemCount = this.#inMemoryGenLeases.get(`${serverId}\0${entry}`) ?? 0;
				if (inMemCount > 0 || quarantinedDirs.has(entry)) {
					deferredAny = true;
					continue;
				}

				const info = this.#inspectGenerationManifest(serverId, entry);
				if (info.kind === "future") {
					futureGens.push({ name: entry, mtimeMs: st.mtimeMs });
					continue;
				}
				await this.#safeTrashAndDelete(serverId, full);
			}

			// Preserve up to the 2 newest unreferenced future generations (`manifestVersion > 1`)
			if (futureGens.length > 2) {
				futureGens.sort((a, b) => b.mtimeMs - a.mtimeMs);
				for (const old of futureGens.slice(2)) {
					await this.#safeTrashAndDelete(serverId, join(sDir, old.name));
				}
			}
		}

		// Sweep unleased `.stage/<serverId>-*` and abandoned `.stage/trash-<serverId>-*` (ONLY when `ready`!)
		const stageRoot = this.#stageRootDir();
		if (existsSync(stageRoot)) {
			for (const entry of readdirSync(stageRoot)) {
				const full = join(stageRoot, entry);
				if (entry.startsWith(`trash-${serverId}-`)) {
					await rm(full, { recursive: true, force: true }).catch(() => {});
					continue;
				}
				if (entry.startsWith(`${serverId}-`)) {
					if (this.#activeStageDirs.has(entry) || quarantinedDirs.has(entry)) {
						deferredAny = true;
						continue;
					}
					await this.#safeTrashAndDelete(serverId, full);
				}
			}
		}

		return { deferredAny };
	}

	/** Atomically renames target directory into `.stage/trash-<serverId>-<rand>/` before `rm -rf`. */
	async #safeTrashAndDelete(serverId: string, dirPath: string): Promise<void> {
		const stageRoot = this.#stageRootDir();
		mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
		const trashPath = join(stageRoot, `trash-${serverId}-${randomBytes(6).toString("hex")}`);
		try {
			await rename(dirPath, trashPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			throw err;
		}
		await rm(trashPath, { recursive: true, force: true });
	}

	async #reprobeQuarantinedLeases(): Promise<void> {
		if (this.#disposed) return;
		for (const [serverId, list] of this.#quarantinedLeases.entries()) {
			const liveProbes = list.filter((q) => !q.corrupt && q.sameBootAndNs && q.pgid !== null);
			if (liveProbes.length === 0) continue;
			await this.#withServerLock(serverId, async () => {
				const current = this.#quarantinedLeases.get(serverId) ?? [];
				const remaining: QuarantinedLeaseRecord[] = [];
				let clearedAny = false;
				for (const rec of current) {
					if (!rec.corrupt && rec.sameBootAndNs && rec.pgid !== null) {
						const alive = await groupAliveNonZombie(rec.pgid, Date.now() + 200);
						if (!alive) {
							unlinkIfExists(rec.filePath);
							clearedAny = true;
							continue;
						}
					}
					remaining.push(rec);
				}
				this.#quarantinedLeases.set(serverId, remaining);
				if (clearedAny && this.#recoveryStates.get(serverId) === "ready") {
					await this.#sweepUnreferencedAndTrashInLock(serverId);
				}
			}).catch(() => {});
		}
	}

	#safeMtime(filePath: string): number {
		try {
			return statSync(filePath).mtimeMs;
		} catch {
			return this.#now();
		}
	}
}
