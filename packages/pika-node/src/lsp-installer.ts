/**
 * Isolated automatic LSP provisioning, forced in-mutex `Allowlist.reload(true)` authorization,
 * and `initialize -> initialized -> shutdown -> exit` smoke probing.
 */
import { type ChildProcess, spawn } from "node:child_process";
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
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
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
const READ_LEASE_UNINSTALL_WAIT_MS = 2_000;
const SMOKE_PROBE_TIMEOUT_MS = 15_000;
const NPM_INSTALL_TIMEOUT_MS = 180_000;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

type LspStateEvent = Extract<NodeEvent, { type: "lsp.state" }>;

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
	now?: () => number;
	installIdGenerator?: () => string;
	npmCommandOverride?: (stageDir: string, spec: LspServerSpec) => { command: string; args: string[]; env?: Record<string, string> } | undefined;
	smokeProbeTimeoutMs?: number;
	npmTimeoutMs?: number;
	/** Optional override for bundled lockfiles directory (tests). */
	lockfilesRootDir?: string;
	/** Start boot sweep automatically on construction (false when run.ts triggers post-bind). */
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

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSafeSingleSegment(name: unknown): name is string {
	return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." && SAFE_SEGMENT_RE.test(name);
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
	#disposed = false;

	/** Boot-snapshotted bundled lockfiles: serverId -> { packageJson, packageLockJson, integrityHash } */
	#lockfileSnapshots = new Map<string, { packageJson: string; packageLockJson: string; integrityHash: string }>();
	#serverLocks = new Map<string, Promise<unknown>>();

	/** In-memory generation refcounts (non-locking synchronous release!). */
	#inMemoryGenLeases = new Map<string, number>();
	#genLeaseWaiters = new Map<string, Set<() => void>>();
	#gcClearingServers = new Set<string>();
	#activeStageDirs = new Set<string>();
	#activeInstall: ActiveInstallJob | undefined;
	#recoveryStarted = false;

	constructor(options: LspInstallerOptions) {
		this.#options = options;
		this.#allowlist = new Allowlist(options.paths);

		this.ready = new Promise<void>((res) => {
			this.#resolveReady = res;
		});

		// Snapshot all bundled lockfiles into memory at boot (survives macOS .app bundle deletion!).
		this.#snapshotBundledLockfiles();

		if (options.autoRecover !== false) {
			void this.recoverAndSweep();
		}
	}

	isProvisioningSupported(): boolean {
		return true;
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

	/** Post-bind boot sweep of leftover `.stage/` directories and unreferenced generations. */
	async recoverAndSweep(): Promise<void> {
		if (this.#recoveryStarted) return await this.ready;
		this.#recoveryStarted = true;

		try {
			for (const sid of this.#discoverAllServerIds()) {
				if (this.#disposed) break;
				await this.#withServerLock(sid, async () => {
					await this.#sweepUnreferencedAndTrashInLock(sid);
				});
			}
		} catch (error) {
			this.#options.log(`lsp-installer: boot sweep error: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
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

	#inspectGenerationManifest(serverId: string, genDirName: string): LspReadyManifest | undefined {
		const genDir = join(this.#serverDir(serverId), genDirName);
		const manifestPath = join(genDir, ".pika-ready.json");
		if (!existsSync(manifestPath)) return undefined;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
		} catch {
			return undefined;
		}
		if (!isRecord(parsed) || parsed.manifestVersion !== 1) return undefined;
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
			return undefined;
		}
		const entryAbs = resolve(genDir, parsed.launch.relEntry);
		if (!inside(entryAbs, genDir) || !existsSync(entryAbs)) return undefined;
		return parsed as unknown as LspReadyManifest;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Managed Server Resolution & In-Memory Leases (`LspInstallerBridge`)

	resolveManagedServer(serverId: string): ManagedServerResolution | undefined {
		if (this.#gcClearingServers.has(serverId)) return undefined;
		const sDir = this.#serverDir(serverId);
		const cur = readSymlinkTargetName(join(sDir, "current"));
		if (!cur) return undefined;

		const manifest = this.#inspectGenerationManifest(serverId, cur);
		if (!manifest) return undefined;

		const genDir = resolveRealPathForPolicy(join(sDir, cur));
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
			generationId: cur,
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
			if (this.#gcClearingServers.has(spec.serverId)) return undefined;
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

		if (targetKind === "generation") {
			await this.#withServerLock(serverId, async () => {
				if (this.#gcClearingServers.has(serverId)) {
					throw new NodeError("busy", `LSP cache for ${serverId} is currently being cleared`);
				}
				const genDir = join(this.#serverDir(serverId), targetDirName);
				if (!existsSync(genDir)) {
					throw new NodeError("not_found", `LSP generation ${targetDirName} for ${serverId} no longer exists`);
				}
				const leaseKey = `${serverId}\0${targetDirName}`;
				this.#inMemoryGenLeases.set(leaseKey, (this.#inMemoryGenLeases.get(leaseKey) ?? 0) + 1);
			});
		}

		let released = false;
		return {
			leaseId,
			// Non-locking synchronous release (NEVER acquires `serverLocks`!)
			release: () => {
				if (released) return;
				released = true;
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
		if (this.#gcClearingServers.has(serverId)) {
			throw new NodeError("busy", `LSP cache for ${serverId} is currently being cleared`);
		}

		const spec = findLspSpecById(serverId);
		if (!spec || !spec.installSupported) {
			throw new NodeError("unsupported", `automatic installation is not supported for ${serverId}`);
		}

		// Global `max 1` install admission
		if (this.#activeInstall) {
			if (this.#activeInstall.serverId === serverId) {
				return { serverId, state: "installing" };
			}
			throw new NodeError("busy", `another LSP install (${this.#activeInstall.serverId}) is already in progress`);
		}

		// Check lockfile snapshot
		const snapshot = this.#lockfileSnapshots.get(serverId);
		if (!snapshot) {
			throw new NodeError("unsupported", `no bundled lockfile snapshot available for ${serverId}`);
		}

		// Fast path: if `current` ALREADY matches (version, integrityHash) and is valid v1, return no-op!
		const existing = this.resolveManagedServer(serverId);
		if (existing) {
			const curManifest = this.#inspectGenerationManifest(serverId, existing.generationId);
			if (
				curManifest &&
				curManifest.version === spec.pinnedVersion &&
				curManifest.integrityHash === snapshot.integrityHash
			) {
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

	#hasActiveInstallOrLease(serverId: string): boolean {
		if (this.#activeInstall?.serverId === serverId) return true;
		const prefix = `${serverId}\0`;
		for (const [key, count] of this.#inMemoryGenLeases.entries()) {
			if (key.startsWith(prefix) && count > 0) return true;
		}
		return false;
	}

	/** Returns true if `serverId` has an active install, GC clear, or any live generation/read lease (used by GC). */
	isServerBusyForGc(serverId: string): boolean {
		return this.#gcClearingServers.has(serverId) || this.#hasActiveInstallOrLease(serverId);
	}

	/** Sweeps unreferenced generation directories and stale stage/trash leftovers across installed LSP servers. */
	async sweepUnreferencedGenerations(): Promise<void> {
		if (this.#disposed) return;
		const toolsDir = this.#toolsDir();
		if (!existsSync(toolsDir)) return;
		const serverIds = new Set<string>();
		let entries: string[];
		try {
			entries = readdirSync(toolsDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const name of entries) {
			if (name.startsWith(".") || !isSafeSingleSegment(name)) continue;
			try {
				const st = lstatSync(join(toolsDir, name));
				if (!st.isSymbolicLink() && st.isDirectory()) serverIds.add(name);
			} catch {
				// Ignore vanished entries
			}
		}
		if (existsSync(this.#stageRootDir())) {
			for (const spec of LSP_CATALOG) serverIds.add(spec.serverId);
		}
		for (const serverId of serverIds) {
			if (this.#disposed) break;
			await this.#withServerLock(serverId, () => this.#sweepUnreferencedAndTrashInLock(serverId));
		}
	}

	/**
	 * Safely removes the managed cache directory for `serverId` under the per-server lock if and only if
	 * no install, generation/read lease, or running server process is active for `serverId`.
	 * Never touches `.watchdog-*` or `.empty-cwd/`.
	 */
	async clearServerCacheForGc(
		serverId: string,
		isRunning?: (serverId: string) => boolean,
	): Promise<{ removed: boolean; reason?: "process" }> {
		if (!isSafeSingleSegment(serverId) || serverId.startsWith(".")) {
			throw new NodeError("invalid", `invalid LSP server id for GC: ${serverId}`);
		}
		return await this.#withServerLock(serverId, async () => {
			if (this.#hasActiveInstallOrLease(serverId) || isRunning?.(serverId)) {
				return { removed: false, reason: "process" };
			}
			this.#gcClearingServers.add(serverId);
			try {
				let realToolsDir: string;
				try {
					realToolsDir = await realpath(this.#toolsDir());
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") return { removed: false };
					throw err;
				}
				const serverDir = this.#serverDir(serverId);
				let st;
				try {
					st = await lstat(serverDir);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") return { removed: false };
					throw err;
				}
				if (st.isSymbolicLink() || !st.isDirectory()) {
					throw new NodeError("invalid", `LSP server cache path must be a real directory: ${serverDir}`);
				}
				const realServerDir = await realpath(serverDir);
				if (realServerDir === realToolsDir || !inside(realServerDir, realToolsDir)) {
					throw new NodeError("invalid", `LSP server cache path escapes tools/lsp root: ${serverDir}`);
				}
				// Re-verify no install, lease, or running process attached across async boundaries before rm.
				if (this.#hasActiveInstallOrLease(serverId) || isRunning?.(serverId)) {
					return { removed: false, reason: "process" };
				}
				await rm(realServerDir, { recursive: true, force: false });
				return { removed: true };
			} finally {
				this.#gcClearingServers.delete(serverId);
			}
		});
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
	 * Stops running servers for `serverId`, unlinks `current`, waits up to `2 s` for active in-memory
	 * `lsp.read_target` leases while holding `serverLocks`, and sweeps unreferenced directories.
	 */
	async uninstall(peer: Peer, serverId: string, _forceClearQuarantine = false): Promise<LspUninstallResult> {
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
			// Stop all running servers of `serverId` (safe inside serverLocks because LspProcessLease.release() is non-locking!)
			await this.#options.stopServersForId(serverId);

			const sDir = this.#serverDir(serverId);
			if (!existsSync(sDir)) {
				return { removed: true };
			}

			unlinkIfExists(join(sDir, "current"));
			unlinkIfExists(join(sDir, "previous"));
			unlinkIfExists(join(sDir, ".promote.json"));

			// Wait up to `2 s` for active in-memory `lsp.read_target` leases while STILL holding `serverLocks`!
			await this.#waitForInMemoryLeasesToDrain(serverId, READ_LEASE_UNINSTALL_WAIT_MS);

			const sweepResult = await this.#sweepUnreferencedAndTrashInLock(serverId);

			this.#options.broadcastState({
				type: "lsp.state",
				serverId,
				state: "missing",
			});

			return {
				removed: true,
				...(sweepResult.deferredAny ? { deferredCleanup: true } : {}),
			};
		});
	}

	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#activeInstall) {
			await this.#cancelJob(this.#activeInstall).catch(() => {});
		}
		this.#allowlist.close();
	}

	// -----------------------------------------------------------------------------------------------------------
	// Install Execution Pipeline (`npm ci --ignore-scripts` -> Smoke Probe -> Exclusive Gen Dir -> Rename & Flip)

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

			// Step 1: Run `npm ci --ignore-scripts --no-audit --no-fund --cache <stage>/.npm-cache` with watchdog!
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

			// Step 4: Exclusively allocate unique physical gen dir `<ver>-<hash8>-<id6>`, rename stage, & flip `current`!
			const hash8 = snapshot.integrityHash.slice(0, 8);
			await this.#withServerLock(spec.serverId, async () => {
				if (job.cancelled || this.#disposed) return;
				this.#verifyInMutexInstallAuthz(job.initiator);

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

				atomicFlipSymlink(join(sDir, "current"), genDirName);
				await this.#sweepUnreferencedAndTrashInLock(spec.serverId);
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

	#verifyInMutexInstallAuthz(initiator: ActiveInstallJob["initiator"]): void {
		if (initiator.kind === "local_socket") return;

		// Forced in-mutex `Allowlist.reload(true)` bypassing `#CHECK_INTERVAL_MS = 250 ms`!
		this.#allowlist.reload(true);
		if (this.#allowlist.error || !this.#allowlist.has(initiator.fingerprint)) {
			throw new NodeError("forbidden", "client authorization revoked before LSP promotion");
		}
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

		const wd = spawn(
			process.execPath,
			[watchdogPath, "--pgid", String(pgid), "--lease-id", lease.leaseId],
			{ detached: true, cwd: emptyCwd, stdio: ["ignore", "ignore", "ignore", "pipe"] },
		);
		wd.unref?.();
		const wdPipe = wd.stdio[3] as Writable | null;
		wdPipe?.on("error", () => {});
		job.activeWatchdogPipe = wdPipe ?? undefined;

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

		const wd = spawn(
			process.execPath,
			[watchdogPath, "--pgid", String(pgid), "--lease-id", lease.leaseId],
			{ detached: true, cwd: emptyCwd, stdio: ["ignore", "ignore", "ignore", "pipe"] },
		);
		wd.unref?.();
		const wdPipe = wd.stdio[3] as Writable | null;
		wdPipe?.on("error", () => {});
		job.activeWatchdogPipe = wdPipe ?? undefined;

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
	// GC & Trash Sweep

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
			await this.#sweepUnreferencedAndTrashInLock(serverId);
		}).catch(() => {});
	}

	async #sweepUnreferencedAndTrashInLock(serverId: string): Promise<{ deferredAny: boolean }> {
		let deferredAny = false;
		const sDir = this.#serverDir(serverId);
		const cur = readSymlinkTargetName(join(sDir, "current"));

		// Sweep unreferenced generation dirs under `<serverId>/`
		if (existsSync(sDir)) {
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
				if (entry === cur) continue;

				const inMemCount = this.#inMemoryGenLeases.get(`${serverId}\0${entry}`) ?? 0;
				if (inMemCount > 0) {
					deferredAny = true;
					continue;
				}
				await this.#safeTrashAndDelete(serverId, full);
			}
		}

		// Sweep leftover `.stage/<serverId>-*` and `.stage/trash-<serverId>-*`
		const stageRoot = this.#stageRootDir();
		if (existsSync(stageRoot)) {
			for (const entry of readdirSync(stageRoot)) {
				const full = join(stageRoot, entry);
				if (entry.startsWith(`trash-${serverId}-`)) {
					await rm(full, { recursive: true, force: true }).catch(() => {});
					continue;
				}
				if (entry.startsWith(`${serverId}-`)) {
					if (this.#activeStageDirs.has(entry)) {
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
}
