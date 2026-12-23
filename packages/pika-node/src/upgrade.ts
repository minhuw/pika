/**
 * Bounded, monotonic, Ed25519-verified self-upgrades for `pika-node` (RFC-004 §3.1.3).
 * Never fetches release manifests or artifacts from `PIKA_URL`.
 *
 * Upgrade commit invariants (`COMPATIBILITY.md` §1.5):
 * 1. Downloads and verifies Ed25519 signature + SHA-256 checksum from an independent release origin.
 * 2. Unpacks `.tar.gz` archives safely (rejecting path traversal) and verifies a runnable entry point
 *    compatible with both standalone `pika-node` and Desktop's `localNode.ts` launcher.
 * 3. Drains active agent runs (unless `force: true`), snapshots the previous symlink for rollback,
 *    records `run/pending-upgrade.json`, flips `runtime/current`, and probes the unpacked runtime.
 * 4. NEVER commits `config.buildNumber` before the target daemon starts and reports the expected
 *    `buildNumber` (either via `activateTarget` or on target daemon boot via `commitPendingUpgradeOnBoot`).
 *    On verification or activation failure, rolls `runtime/current` back to the previous release.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fromBase64Url, type NodeUpgradeLastResult, type NodeUpgradeResult } from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { BUILD_NUMBER, type Paths, rotateLogIfOversizedSync, VERSION, writeAtomic } from "./paths.ts";
import type { Config } from "./store.ts";

const execFileAsync = promisify(execFile);

// Component-scoped stable release channel (`COMPATIBILITY.md` §1.5 & §2.3):
// independent of repo-wide `releases/latest` (which can point at Desktop or Server releases).
export const DEFAULT_RELEASE_REPO = "minhuw/pika";
export const DEFAULT_RELEASE_URL = `https://github.com/${DEFAULT_RELEASE_REPO}/releases/download/node-stable/pika-node-manifest.json`;
export const DEFAULT_DRAIN_TIMEOUT_SEC = 300;
export const EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA9fQP0QchfpVIlRjKwYF4Z8he19dAJj1nVksrVkaO6Ag=
-----END PUBLIC KEY-----
`;

const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export interface ReleaseArtifact {
	url: string;
	sha256: string;
	size?: number;
}

export interface ReleaseManifest {
	version: string;
	buildNumber: number;
	publishedAt?: string;
	artifacts: Record<string, ReleaseArtifact>;
}

export interface SignedReleaseEnvelope {
	manifestJson: string;
	signature: string;
}

export interface PendingUpgradeRecord {
	targetVersion: string;
	targetBuildNumber: number;
	previousVersion: string;
	previousBuildNumber: number;
	releaseDir: string;
	previousReleaseDir?: string;
	stagedAt: number;
}

const isLoopbackHost = (hostname: string): boolean =>
	hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";

/**
 * Validates that `releaseUrl` uses `https://` (or loopback `http://` for local tests)
 * and strictly rejects any URL sharing an origin with `serverUrl` (`PIKA_URL`).
 */
export function assertIndependentReleaseOrigin(releaseUrl: string, serverUrl?: string): URL {
	let releaseParsed: URL;
	try {
		releaseParsed = new URL(releaseUrl);
	} catch {
		throw new NodeError("invalid", `invalid release URL: ${releaseUrl}`);
	}

	const allowedProtocol =
		releaseParsed.protocol === "https:" || (releaseParsed.protocol === "http:" && isLoopbackHost(releaseParsed.hostname));
	if (!allowedProtocol) {
		throw new NodeError("invalid", "release URL must use https:// (or loopback http:// for local tests)");
	}

	if (serverUrl) {
		let serverParsed: URL;
		try {
			serverParsed = new URL(serverUrl);
		} catch {
			throw new NodeError("invalid", `invalid serverUrl: ${serverUrl}`);
		}
		if (releaseParsed.origin === serverParsed.origin) {
			throw new NodeError("forbidden", "release origin must be independent of PIKA_URL");
		}
	}

	return releaseParsed;
}

function decodeSignatureBytes(signature: string): Buffer | undefined {
	const trimmed = signature.trim();
	if (!trimmed) return undefined;
	const urlDecoded = fromBase64Url(trimmed);
	if (urlDecoded) return Buffer.from(urlDecoded);
	if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 !== 1) {
		return Buffer.from(trimmed, "base64");
	}
	return undefined;
}

function parseEd25519PublicKey(publicKeyPemOrB64: string) {
	const trimmed = publicKeyPemOrB64.trim();
	const key = trimmed.includes("-----BEGIN")
		? createPublicKey(trimmed)
		: (() => {
				const derBytes = fromBase64Url(trimmed) ?? Buffer.from(trimmed, "base64");
				return derBytes.length > 0 ? createPublicKey({ key: Buffer.from(derBytes), format: "der", type: "spki" }) : undefined;
			})();
	return key?.asymmetricKeyType === "ed25519" ? key : undefined;
}

const rmSafe = (targetPath: string, recursive = false): void => {
	try {
		rmSync(targetPath, { recursive, force: true });
	} catch {
		/* best effort */
	}
};

const parseVersionBuild = (raw: unknown): { version?: string; buildNumber?: number } => {
	const rec = raw as { version?: unknown; buildNumber?: unknown } | undefined;
	return {
		...(typeof rec?.version === "string" ? { version: rec.version } : {}),
		...(typeof rec?.buildNumber === "number" ? { buildNumber: rec.buildNumber } : {}),
	};
};

/**
 * Verifies an Ed25519 signature (base64 or base64url) over `manifestBytes` against a PEM or base64/base64url SPKI key.
 */
export function verifyManifestSignature(manifestBytes: Buffer | string, signature: string, publicKeyPemOrB64: string): boolean {
	try {
		const keyObject = parseEd25519PublicKey(publicKeyPemOrB64);
		if (!keyObject) return false;
		const sigBytes = decodeSignatureBytes(signature);
		if (sigBytes?.length !== 64) return false;
		const payload = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes, "utf8");
		return verify(null, payload, keyObject, sigBytes);
	} catch {
		return false;
	}
}

/**
 * Resolves the runnable entry inside an unpacked release directory using the exact same layout
 * contract as `apps/desktop/src/main/localNode.ts` (`resolvePikaNodeEntryFromDir`).
 */
export function resolveRunnableReleaseEntry(rootDir: string): { entry: string; pathsModule?: string; needsNode: boolean } | null {
	const entry = join(rootDir, "packages", "pika-node", "src", "cli.ts");
	if (!existsSync(entry)) return null;
	const pathsModule = join(rootDir, "packages", "pika-node", "src", "paths.ts");
	return { entry, ...(existsSync(pathsModule) ? { pathsModule } : {}), needsNode: true };
}

function isGzipArchive(bytes: Buffer): boolean {
	return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function unpackTarGzSafely(archiveBytes: Buffer, targetDir: string, stagingParent: string): Promise<void> {
	await mkdir(stagingParent, { recursive: true, mode: 0o755 });
	const tmpWork = join(stagingParent, `.stage-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	const archivePath = join(tmpWork, "release.tar.gz");
	const extractDir = join(tmpWork, "extracted");
	await mkdir(extractDir, { recursive: true, mode: 0o755 });

	try {
		await writeFile(archivePath, archiveBytes, { mode: 0o600 });
		let listingRaw: string;
		try {
			const res = await execFileAsync("tar", ["-tzf", archivePath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
			listingRaw = res.stdout;
		} catch (error) {
			throw new NodeError("invalid", `release archive is not a valid gzip tarball: ${error instanceof Error ? error.message : String(error)}`);
		}
		const entries = listingRaw
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		if (entries.length === 0) {
			throw new NodeError("invalid", "release archive is empty");
		}
		for (const entry of entries) {
			if (entry.startsWith("/") || entry.split("/").includes("..")) {
				throw new NodeError("invalid", `release archive contains unsafe path: ${entry}`);
			}
		}

		await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir], { maxBuffer: 64 * 1024 * 1024 });

		// Unwrap a single top-level wrapper directory (e.g. `pika-node-0.2.0-darwin-arm64/`) so
		// `runtime/current/packages/pika-node/src/cli.ts` is directly resolvable by Desktop and service launchers.
		const topEntries = (await readdir(extractDir)).filter((name) => name !== "." && name !== "..");
		let payloadRoot = extractDir;
		if (topEntries.length === 1) {
			const only = join(extractDir, topEntries[0]!);
			if ((await lstat(only)).isDirectory()) {
				payloadRoot = only;
			}
		}

		if (existsSync(targetDir)) {
			await rm(targetDir, { recursive: true, force: true });
		}
		await mkdir(dirname(targetDir), { recursive: true, mode: 0o755 });
		await rename(payloadRoot, targetDir);
	} finally {
		await rm(tmpWork, { recursive: true, force: true });
	}
}

async function probeUnpackedRuntimeBuild(
	releaseDir: string,
	resolved: { entry: string; pathsModule?: string; needsNode: boolean },
): Promise<{ version?: string; buildNumber?: number }> {
	// 1. Verify `release-metadata.json` when present.
	const metaPath = join(releaseDir, "release-metadata.json");
	let metaInfo: { version?: string; buildNumber?: number } | undefined;
	if (existsSync(metaPath)) {
		try {
			metaInfo = parseVersionBuild(JSON.parse(await readFile(metaPath, "utf8")));
		} catch (error) {
			throw new NodeError("invalid", `invalid release-metadata.json: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	// 2. Execute a real Node probe of the unpacked runtime (`paths.ts` or `--build-info`) to confirm
	//    it loads cleanly and reports the expected version and BUILD_NUMBER.
	if (resolved.pathsModule) {
		try {
			const { stdout: out } = await execFileAsync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.env.PIKA_PROBE_PATHS).href); console.log(JSON.stringify({ version: m.VERSION, buildNumber: m.BUILD_NUMBER }));',
				],
				{
					encoding: "utf8",
					env: { ...process.env, PIKA_PROBE_PATHS: resolved.pathsModule },
					timeout: 10_000,
				},
			);
			const reported = parseVersionBuild(JSON.parse(out.trim()));
			if (metaInfo?.version && reported.version && metaInfo.version !== reported.version) {
				throw new NodeError("conflict", `unpacked runtime VERSION (${reported.version}) does not match release-metadata.json (${metaInfo.version})`);
			}
			if (metaInfo?.buildNumber && reported.buildNumber && metaInfo.buildNumber !== reported.buildNumber) {
				throw new NodeError(
					"conflict",
					`unpacked runtime BUILD_NUMBER (${reported.buildNumber}) does not match release-metadata.json (${metaInfo.buildNumber})`,
				);
			}
			return reported;
		} catch (error) {
			if (error instanceof NodeError) throw error;
			throw new NodeError("conflict", `failed to probe unpacked runtime: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	return metaInfo ?? {};
}

function readSymlinkSafe(linkPath: string): string | undefined {
	try {
		return readlinkSync(linkPath);
	} catch {
		return undefined;
	}
}

function atomicSymlink(target: string, linkPath: string): void {
	mkdirSync(dirname(linkPath), { recursive: true, mode: 0o700 });
	const tmpLink = `${linkPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
	symlinkSync(target, tmpLink);
	renameSync(tmpLink, linkPath);
}

function rollbackRuntimeSymlink(linkPath: string, previousTarget: string | undefined, pendingUpgradePath: string): void {
	try {
		if (previousTarget) atomicSymlink(previousTarget, linkPath);
		else rmSync(linkPath, { force: true });
	} catch {
		/* best-effort rollback */
	}
	rmSafe(pendingUpgradePath);
}

export function readUpgradeResult(paths: Paths): NodeUpgradeLastResult | undefined {
	if (!existsSync(paths.upgradeResult)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(paths.upgradeResult, "utf8")) as Record<string, unknown>;
		if (typeof raw.status !== "string" || !raw.status.trim()) return undefined;
		return {
			status: raw.status,
			...(typeof raw.targetVersion === "string" ? { targetVersion: raw.targetVersion } : {}),
			...(typeof raw.targetBuildNumber === "number" && Number.isSafeInteger(raw.targetBuildNumber)
				? { targetBuildNumber: raw.targetBuildNumber }
				: {}),
			...(typeof raw.reason === "string" && raw.reason.trim() ? { reason: raw.reason.trim().slice(0, 512) } : {}),
			...(typeof raw.at === "number" && Number.isFinite(raw.at) ? { at: Math.floor(raw.at) } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Returns true when the running `pika-node` entrypoint resides under `$PIKA_NODE_HOME/runtime/`
 * (i.e. a managed `runtime/current` / `runtime/releases/*` install rather than a developer git checkout).
 */
export function isManagedRuntime(paths: Paths, currentEntryPath?: string): boolean {
	try {
		const entry = currentEntryPath ?? join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
		if (!existsSync(entry)) return false;
		const realEntry = realpathSync(entry);
		const runtimeDir = dirname(paths.runtimeLink);
		if (!existsSync(runtimeDir)) return false;
		const realRuntime = realpathSync(runtimeDir);
		if (realEntry === realRuntime || realEntry.startsWith(`${realRuntime}${sep}`)) {
			return true;
		}
		if (existsSync(paths.runtimeLink)) {
			const realCurrent = realpathSync(paths.runtimeLink);
			if (realEntry === realCurrent || realEntry.startsWith(`${realCurrent}${sep}`)) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}

export interface CheckedReleaseManifest {
	notModified: boolean;
	etag?: string;
	manifest?: ReleaseManifest;
	releaseUrl: string;
}

/**
 * Fetches and Ed25519-verifies the independent release manifest without downloading any tarball.
 * Supports conditional `If-None-Match` (`304 Not Modified`) for lightweight periodic checks.
 */
export async function checkReleaseManifest(options: {
	config: Config;
	releaseUrl?: string;
	publisherPublicKey?: string;
	etag?: string;
	fetchFn?: typeof fetch;
}): Promise<CheckedReleaseManifest> {
	const releaseUrl = options.releaseUrl ?? process.env.PIKA_NODE_RELEASE_URL ?? options.config.releaseUrl ?? DEFAULT_RELEASE_URL;
	const serverUrl = options.config.server?.url;
	assertIndependentReleaseOrigin(releaseUrl, serverUrl);

	const publisherKey =
		options.publisherPublicKey ??
		process.env.PIKA_NODE_PUBLISHER_KEY ??
		options.config.publisherPublicKey ??
		EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM;

	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const headers: Record<string, string> = {};
	if (options.etag) headers["if-none-match"] = options.etag;

	const resp = await fetchFn(releaseUrl, Object.keys(headers).length > 0 ? { headers } : undefined);
	if (resp.status === 304) {
		return { notModified: true, etag: resp.headers.get("etag") ?? options.etag, releaseUrl };
	}
	if (!resp.ok) {
		throw new NodeError("io", `failed to fetch release manifest: HTTP ${resp.status}`);
	}
	let rawEnvelope: unknown;
	try {
		rawEnvelope = (await resp.json()) as unknown;
	} catch {
		throw new NodeError("invalid", "release manifest response was not valid JSON");
	}
	const { manifest, manifestBytes, signature } = parseEnvelope(rawEnvelope);
	if (!verifyManifestSignature(manifestBytes, signature, publisherKey)) {
		throw new NodeError("permission_denied", "release manifest Ed25519 signature verification failed");
	}
	const nextEtag = resp.headers.get("etag") ?? undefined;
	return { notModified: false, ...(nextEtag ? { etag: nextEtag } : {}), manifest, releaseUrl };
}

export interface StagedReleaseInfo {
	releaseDir: string;
	entry: string;
	version: string;
	buildNumber: number;
	previousDir?: string;
}

/**
 * Downloads, checksum-verifies, safely unpacks, and `--build-info`-probes a manifest release into
 * `$PIKA_NODE_HOME/runtime/releases/b<build>-<version>` WITHOUT switching `runtime/current`.
 * Safe to invoke in the background while sessions are active.
 */
export async function stageReleaseFromManifest(options: {
	paths: Paths;
	config: Config;
	manifest: ReleaseManifest;
	platformKey?: string;
	runtimeDir?: string;
	fetchFn?: typeof fetch;
	log?: (line: string) => void;
}): Promise<StagedReleaseInfo> {
	const platformKey = options.platformKey ?? `${process.platform}-${process.arch}`;
	const artifact = options.manifest.artifacts[platformKey];
	if (!artifact || typeof artifact.url !== "string" || typeof artifact.sha256 !== "string" || !SHA256_HEX_RE.test(artifact.sha256)) {
		throw new NodeError("not_found", `no valid release artifact for platform ${platformKey}`);
	}
	assertIndependentReleaseOrigin(artifact.url, options.config.server?.url);

	const runtimeDir = options.runtimeDir ?? dirname(options.paths.runtimeLink);
	const releasesRoot = join(runtimeDir, "releases");
	const releaseDir = join(releasesRoot, `b${options.manifest.buildNumber}-${options.manifest.version}`);
	const previousTarget = readSymlinkSafe(options.paths.runtimeLink);
	const previousDir = previousTarget && previousTarget !== releaseDir ? previousTarget : undefined;

	// Fast-path: reuse already unpacked & probed releaseDir if it still passes exact build-info verification.
	const existingRunnable = resolveRunnableReleaseEntry(releaseDir);
	if (existingRunnable) {
		try {
			const probedExisting = await probeUnpackedRuntimeBuild(releaseDir, existingRunnable);
			if (probedExisting.version === options.manifest.version && probedExisting.buildNumber === options.manifest.buildNumber) {
				return {
					releaseDir,
					entry: existingRunnable.entry,
					version: options.manifest.version,
					buildNumber: options.manifest.buildNumber,
					...(previousDir ? { previousDir } : {}),
				};
			}
		} catch {
			// Fall through to clean re-download & unpack.
		}
	}

	const fetchFn = options.fetchFn ?? globalThis.fetch;
	options.log?.(`auto-upgrade: downloading artifact for ${platformKey} from ${artifact.url}`);
	const artifactResponse = await fetchFn(artifact.url);
	if (!artifactResponse.ok) {
		throw new NodeError("io", `failed to fetch release artifact: HTTP ${artifactResponse.status}`);
	}
	const artifactBytes = Buffer.from(await artifactResponse.arrayBuffer());
	if (artifact.size !== undefined && artifactBytes.length !== artifact.size) {
		throw new NodeError("conflict", `artifact size mismatch: expected ${artifact.size} bytes, got ${artifactBytes.length}`);
	}
	const actualSha256 = createHash("sha256").update(artifactBytes).digest("hex");
	if (actualSha256 !== artifact.sha256.toLowerCase()) {
		throw new NodeError("conflict", `artifact SHA-256 mismatch: expected ${artifact.sha256.toLowerCase()}, got ${actualSha256}`);
	}
	if (!isGzipArchive(artifactBytes)) {
		throw new NodeError("invalid", "release artifact must be a gzipped tar archive (.tar.gz) containing a runnable pika-node runtime");
	}

	await unpackTarGzSafely(artifactBytes, releaseDir, releasesRoot);
	const runnable = resolveRunnableReleaseEntry(releaseDir);
	if (!runnable) {
		await rm(releaseDir, { recursive: true, force: true });
		throw new NodeError(
			"invalid",
			`unpacked release ${options.manifest.version} (build ${options.manifest.buildNumber}) has no runnable pika-node entry point`,
		);
	}
	const probed = await probeUnpackedRuntimeBuild(releaseDir, runnable);
	if (probed.version && probed.version !== options.manifest.version) {
		await rm(releaseDir, { recursive: true, force: true });
		throw new NodeError("conflict", `unpacked runtime version ${probed.version} does not match manifest version ${options.manifest.version}`);
	}
	if (probed.buildNumber !== undefined && probed.buildNumber !== options.manifest.buildNumber) {
		await rm(releaseDir, { recursive: true, force: true });
		throw new NodeError(
			"conflict",
			`unpacked runtime buildNumber ${probed.buildNumber} does not match manifest buildNumber ${options.manifest.buildNumber}`,
		);
	}
	await writeFile(join(releaseDir, "manifest.json"), `${JSON.stringify(options.manifest, null, 2)}\n`, { mode: 0o644 });
	return {
		releaseDir,
		entry: runnable.entry,
		version: options.manifest.version,
		buildNumber: options.manifest.buildNumber,
		...(previousDir ? { previousDir } : {}),
	};
}

export function readPendingUpgrade(paths: Paths): PendingUpgradeRecord | undefined {
	if (!existsSync(paths.pendingUpgrade)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(paths.pendingUpgrade, "utf8")) as Partial<PendingUpgradeRecord>;
		if (
			typeof raw.targetVersion !== "string" ||
			typeof raw.targetBuildNumber !== "number" ||
			!Number.isSafeInteger(raw.targetBuildNumber) ||
			typeof raw.releaseDir !== "string"
		) {
			return undefined;
		}
		return {
			targetVersion: raw.targetVersion,
			targetBuildNumber: raw.targetBuildNumber,
			previousVersion: typeof raw.previousVersion === "string" ? raw.previousVersion : "",
			previousBuildNumber: typeof raw.previousBuildNumber === "number" ? raw.previousBuildNumber : 0,
			releaseDir: raw.releaseDir,
			...(typeof raw.previousReleaseDir === "string" ? { previousReleaseDir: raw.previousReleaseDir } : {}),
			stagedAt: typeof raw.stagedAt === "number" ? raw.stagedAt : 0,
		};
	} catch {
		return undefined;
	}
}

/**
 * Copies the zero-dependency `upgrade-supervisor.mjs` launcher to `$PIKA_NODE_HOME/runtime/supervisor.mjs`
 * so upgrade activation and automatic rollback run completely outside the target runtime.
 */
export function stageUpgradeSupervisor(paths: Paths): string {
	const src = join(dirname(fileURLToPath(import.meta.url)), "upgrade-supervisor.mjs");
	if (!existsSync(src)) {
		throw new NodeError("io", `missing upgrade supervisor script at ${src}`);
	}
	mkdirSync(dirname(paths.supervisorScript), { recursive: true, mode: 0o700 });
	copyFileSync(src, paths.supervisorScript);
	try {
		chmodSync(paths.supervisorScript, 0o755);
	} catch {
		// Best effort on non-POSIX filesystems.
	}
	return paths.supervisorScript;
}

/**
 * Spawns the independent detached upgrade supervisor process for RPC-triggered upgrades (`node.upgrade`).
 * The supervisor waits `delayMs` so the RPC reply flushes cleanly, then stops the old daemon, switches
 * `runtime/current`, starts the candidate, verifies exact `{ version, buildNumber }` over `daemon.sock`,
 * commits `config.buildNumber`, or rolls back `runtime/current` and restarts the old daemon on failure.
 */
export function spawnDetachedUpgradeSupervisor(options: {
	paths: Paths;
	supervisorScript: string;
	targetDir: string;
	targetVersion: string;
	targetBuildNumber: number;
	previousDir?: string;
	previousEntry?: string;
	previousPid?: number;
	previousVersion?: string;
	previousBuildNumber?: number;
	delayMs?: number;
	readyTimeoutMs?: number;
}): number | undefined {
	mkdirSync(dirname(options.paths.daemonLog), { recursive: true, mode: 0o700 });
	rotateLogIfOversizedSync(options.paths.daemonLog);
	const logFd = openSync(options.paths.daemonLog, "a", 0o600);
	const args = [
		options.supervisorScript,
		"--home", options.paths.home,
		"--target-dir", options.targetDir,
		"--target-version", options.targetVersion,
		"--target-build", String(options.targetBuildNumber),
	];
	const optionalFlags: ReadonlyArray<[string, string | number | undefined]> = [
		["--previous-dir", options.previousDir],
		["--previous-entry", options.previousEntry],
		["--previous-pid", options.previousPid],
		["--previous-version", options.previousVersion],
		["--previous-build", options.previousBuildNumber],
		["--delay-ms", options.delayMs],
		["--ready-timeout-ms", options.readyTimeoutMs],
	];
	for (const [flag, val] of optionalFlags) {
		if (val !== undefined && val !== "") args.push(flag, String(val));
	}

	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(process.execPath, args, {
			detached: true,
			stdio: ["ignore", logFd, logFd],
			env: { ...process.env, PIKA_NODE_HOME: options.paths.home },
			cwd: "/",
		});
	} finally {
		closeSync(logFd);
	}
	child.unref();
	return child.pid;
}

/**
 * Called by the newly started daemon (`runDaemon`) AFTER it binds its socket and reports live state.
 * Commits `config.buildNumber` ONLY when BOTH `runningVersion` and `runningBuildNumber` match the
 * signed pending target EXACTLY (`COMPATIBILITY.md` §1.5).
 */
export function commitPendingUpgradeOnBoot(
	paths: Paths,
	runningVersion: string,
	runningBuildNumber: number,
	loadConfigFn: (p: Paths) => Config,
	saveConfigFn: (p: Paths, cfg: Config) => void,
	log?: (line: string) => void,
): { committed: boolean; rolledBack?: boolean; targetBuildNumber?: number } {
	const pending = readPendingUpgrade(paths);
	if (!pending) return { committed: false };
	if (runningVersion === pending.targetVersion && runningBuildNumber === pending.targetBuildNumber) {
		try {
			const cfg = loadConfigFn(paths);
			cfg.buildNumber = runningBuildNumber;
			saveConfigFn(paths, cfg);
		} catch (error) {
			log?.(`upgrade commit warning: could not update config.buildNumber: ${error instanceof Error ? error.message : String(error)}`);
		}
		rmSafe(paths.pendingUpgrade);
		log?.(`upgrade committed on boot: v${runningVersion} (build ${runningBuildNumber})`);
		return { committed: true, targetBuildNumber: pending.targetBuildNumber };
	}
	log?.(
		`pending upgrade mismatch on boot: running v${runningVersion} (build ${runningBuildNumber}), expected exact v${pending.targetVersion} (build ${pending.targetBuildNumber}); leaving config.buildNumber uncommitted`,
	);
	return { committed: false, targetBuildNumber: pending.targetBuildNumber };
}

export interface UpgradeOptions {
	paths: Paths;
	config: Config;
	saveConfig?: (config: Config) => void;
	currentVersion?: string;
	currentBuildNumber?: number;
	targetVersion?: string;
	force?: boolean;
	drainTimeoutSec?: number;
	activeRunsCount?: () => number;
	waitForDrain?: (timeoutMs: number) => Promise<boolean>;
	/**
	 * When `true`, leaves `runtime/current` untouched during staging so an independent external supervisor
	 * (`upgrade-supervisor.mjs`) can stop the old daemon, switch `runtime/current`, boot the candidate,
	 * verify exact `{ version, buildNumber }` over `daemon.sock`, and roll back + restart old daemon on failure.
	 */
	deferRuntimeSwitch?: boolean;
	/**
	 * Optional callback invoked after staging & copying `supervisor.mjs` (used by RPC `node.upgrade`
	 * to spawn the detached independent supervisor before replying).
	 */
	onStagedForSupervisor?: (ctx: {
		releaseDir: string;
		entry: string;
		previousDir?: string;
		targetVersion: string;
		targetBuildNumber: number;
		supervisorScript: string;
	}) => void;
	/**
	 * Optional activation hook that launches/restarts the target daemon and returns the
	 * `{ version, buildNumber }` reported by the running target daemon.
	 * When provided, `config.buildNumber` is committed ONLY if activation succeeds and reports
	 * exact `version === manifest.version && buildNumber === manifest.buildNumber`; otherwise
	 * `runtime/current` is rolled back automatically.
	 */
	activateTarget?: (ctx: {
		releaseDir: string;
		entry: string;
		previousDir?: string;
		targetVersion: string;
		targetBuildNumber: number;
	}) => Promise<{ version: string; buildNumber: number }>;
	fetchFn?: typeof fetch;
	releaseUrl?: string;
	publisherPublicKey?: string;
	runtimeDir?: string;
	platformKey?: string;
	log?: (line: string) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function defaultWaitForDrain(activeRunsCount: () => number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + Math.max(0, timeoutMs);
	while (activeRunsCount() > 0) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return false;
		await sleep(Math.min(50, remaining));
	}
	return true;
}

function parseEnvelope(raw: unknown): { manifest: ReleaseManifest; manifestBytes: string; signature: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NodeError("invalid", "malformed release manifest envelope");
	}
	const envelope = raw as Partial<SignedReleaseEnvelope>;
	if (typeof envelope.signature !== "string" || envelope.signature.trim().length === 0) {
		throw new NodeError("permission_denied", "release manifest missing Ed25519 signature");
	}

	if (typeof envelope.manifestJson !== "string") {
		throw new NodeError("invalid", "release envelope missing manifestJson payload");
	}
	const manifestBytes = envelope.manifestJson;
	let manifest: unknown;
	try {
		manifest = JSON.parse(envelope.manifestJson) as unknown;
	} catch {
		throw new NodeError("invalid", "release manifestJson is not valid JSON");
	}

	const m = manifest as Partial<ReleaseManifest>;
	if (
		typeof m.version !== "string" ||
		!SAFE_VERSION_RE.test(m.version) ||
		typeof m.buildNumber !== "number" ||
		!Number.isSafeInteger(m.buildNumber) ||
		m.buildNumber < 1 ||
		!m.artifacts ||
		typeof m.artifacts !== "object" ||
		Array.isArray(m.artifacts)
	) {
		throw new NodeError("invalid", "release manifest failed schema validation");
	}

	return {
		manifest: m as ReleaseManifest,
		manifestBytes,
		signature: envelope.signature,
	};
}

/**
 * Fetches, verifies, unpacks, drains, stages, probes, and atomically switches `paths.runtimeLink`
 * to a newer verified release. Commits `config.buildNumber` ONLY after target activation succeeds
 * (or defers commit to `commitPendingUpgradeOnBoot` when the target daemon boots).
 */
export async function performUpgrade(options: UpgradeOptions): Promise<NodeUpgradeResult> {
	const currentVersion = options.currentVersion ?? VERSION;
	const currentBuildNumber = options.currentBuildNumber ?? Math.max(BUILD_NUMBER, options.config.buildNumber ?? 0);
	const releaseUrl = options.releaseUrl ?? process.env.PIKA_NODE_RELEASE_URL ?? options.config.releaseUrl ?? DEFAULT_RELEASE_URL;
	const serverUrl = options.config.server?.url;

	assertIndependentReleaseOrigin(releaseUrl, serverUrl);

	const publisherKey =
		options.publisherPublicKey ??
		process.env.PIKA_NODE_PUBLISHER_KEY ??
		options.config.publisherPublicKey ??
		EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM;

	const fetchFn = options.fetchFn ?? globalThis.fetch;
	options.log?.(`fetching release manifest from ${releaseUrl}`);

	const manifestResponse = await fetchFn(releaseUrl);
	if (!manifestResponse.ok) {
		throw new NodeError("io", `failed to fetch release manifest: HTTP ${manifestResponse.status}`);
	}

	let rawEnvelope: unknown;
	try {
		rawEnvelope = (await manifestResponse.json()) as unknown;
	} catch {
		throw new NodeError("invalid", "release manifest response was not valid JSON");
	}

	const { manifest, manifestBytes, signature } = parseEnvelope(rawEnvelope);

	if (!verifyManifestSignature(manifestBytes, signature, publisherKey)) {
		throw new NodeError("permission_denied", "release manifest Ed25519 signature verification failed");
	}

	if (options.targetVersion && manifest.version !== options.targetVersion) {
		throw new NodeError("not_found", `requested version ${options.targetVersion} does not match manifest version ${manifest.version}`);
	}

	if (manifest.buildNumber < currentBuildNumber) {
		throw new NodeError(
			"conflict",
			`downgrade rejected: manifest buildNumber ${manifest.buildNumber} < current buildNumber ${currentBuildNumber}`,
		);
	}
	if (manifest.buildNumber === currentBuildNumber) {
		return {
			status: "up_to_date",
			currentVersion,
			targetVersion: manifest.version,
			buildNumber: manifest.buildNumber,
		};
	}

	const platformKey = options.platformKey ?? `${process.platform}-${process.arch}`;
	const artifact = manifest.artifacts[platformKey];
	if (!artifact || typeof artifact.url !== "string" || typeof artifact.sha256 !== "string" || !SHA256_HEX_RE.test(artifact.sha256)) {
		throw new NodeError("not_found", `no valid release artifact for platform ${platformKey}`);
	}

	assertIndependentReleaseOrigin(artifact.url, serverUrl);

	options.log?.(`downloading artifact for ${platformKey} from ${artifact.url}`);
	const artifactResponse = await fetchFn(artifact.url);
	if (!artifactResponse.ok) {
		throw new NodeError("io", `failed to fetch release artifact: HTTP ${artifactResponse.status}`);
	}
	const artifactBytes = Buffer.from(await artifactResponse.arrayBuffer());
	if (artifact.size !== undefined && artifactBytes.length !== artifact.size) {
		throw new NodeError("conflict", `artifact size mismatch: expected ${artifact.size} bytes, got ${artifactBytes.length}`);
	}

	const actualSha256 = createHash("sha256").update(artifactBytes).digest("hex");
	if (actualSha256 !== artifact.sha256.toLowerCase()) {
		throw new NodeError("conflict", `artifact SHA-256 mismatch: expected ${artifact.sha256.toLowerCase()}, got ${actualSha256}`);
	}

	if (!isGzipArchive(artifactBytes)) {
		throw new NodeError("invalid", "release artifact must be a gzipped tar archive (.tar.gz) containing a runnable pika-node runtime");
	}

	const drainTimeoutSec = options.drainTimeoutSec ?? DEFAULT_DRAIN_TIMEOUT_SEC;
	const activeRunsCount = options.activeRunsCount ?? (() => 0);
	if (activeRunsCount() > 0) {
		const waitMs = Math.max(0, drainTimeoutSec) * 1_000;
		options.log?.(`draining ${activeRunsCount()} active run(s) for up to ${drainTimeoutSec}s`);
		if (options.waitForDrain) {
			await options.waitForDrain(waitMs);
		} else {
			await defaultWaitForDrain(activeRunsCount, waitMs);
		}
		const remaining = activeRunsCount();
		if (remaining > 0 && !options.force) {
			return {
				status: "aborted",
				currentVersion,
				targetVersion: manifest.version,
				buildNumber: manifest.buildNumber,
				activeRuns: remaining,
				message: "active runs did not drain within timeout",
			};
		}
	}

	const runtimeDir = options.runtimeDir ?? dirname(options.paths.runtimeLink);
	const releasesRoot = join(runtimeDir, "releases");
	const releaseDir = join(releasesRoot, `b${manifest.buildNumber}-${manifest.version}`);
	await unpackTarGzSafely(artifactBytes, releaseDir, releasesRoot);

	const runnable = resolveRunnableReleaseEntry(releaseDir);
	if (!runnable) {
		await rm(releaseDir, { recursive: true, force: true });
		throw new NodeError(
			"invalid",
			`unpacked release ${manifest.version} (build ${manifest.buildNumber}) has no runnable pika-node entry point`,
		);
	}

	const probed = await probeUnpackedRuntimeBuild(releaseDir, runnable);
	if (probed.version && probed.version !== manifest.version) {
		await rm(releaseDir, { recursive: true, force: true });
		throw new NodeError("conflict", `unpacked runtime version ${probed.version} does not match manifest version ${manifest.version}`);
	}
	if (probed.buildNumber !== undefined && probed.buildNumber !== manifest.buildNumber) {
		await rm(releaseDir, { recursive: true, force: true });
		throw new NodeError(
			"conflict",
			`unpacked runtime buildNumber ${probed.buildNumber} does not match manifest buildNumber ${manifest.buildNumber}`,
		);
	}

	await writeFile(join(releaseDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });

	const previousTarget = readSymlinkSafe(options.paths.runtimeLink);
	const previousDir = previousTarget && previousTarget !== releaseDir ? previousTarget : undefined;
	if (!options.deferRuntimeSwitch) {
		if (previousDir) {
			atomicSymlink(previousDir, options.paths.previousRuntimeLink);
		}
		const pending: PendingUpgradeRecord = {
			targetVersion: manifest.version,
			targetBuildNumber: manifest.buildNumber,
			previousVersion: currentVersion,
			previousBuildNumber: currentBuildNumber,
			releaseDir,
			...(previousDir ? { previousReleaseDir: previousDir } : {}),
			stagedAt: Date.now(),
		};
		writeAtomic(options.paths.pendingUpgrade, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
		atomicSymlink(releaseDir, options.paths.runtimeLink);
	}

	if (options.activateTarget) {
		let activated: { version: string; buildNumber: number };
		try {
			activated = await options.activateTarget({
				releaseDir,
				entry: runnable.entry,
				...(previousDir ? { previousDir } : {}),
				targetVersion: manifest.version,
				targetBuildNumber: manifest.buildNumber,
			});
		} catch (error) {
			if (!options.deferRuntimeSwitch) {
				rollbackRuntimeSymlink(options.paths.runtimeLink, previousTarget, options.paths.pendingUpgrade);
			}
			throw new NodeError(
				"conflict",
				`target daemon failed to start; rolled back runtime symlink: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (activated.version !== manifest.version || activated.buildNumber !== manifest.buildNumber) {
			rollbackRuntimeSymlink(options.paths.runtimeLink, previousTarget, options.paths.pendingUpgrade);
			throw new NodeError(
				"conflict",
				`target daemon reported v${activated.version} build ${activated.buildNumber} (expected exact v${manifest.version} build ${manifest.buildNumber}); rolled back runtime symlink`,
			);
		}
		if (options.saveConfig) {
			options.config.buildNumber = activated.buildNumber;
			options.saveConfig(options.config);
		}
		rmSafe(options.paths.pendingUpgrade);
		options.log?.(`activated and committed release ${manifest.version} (build ${manifest.buildNumber}) at ${releaseDir}`);
		return {
			status: "upgrading",
			currentVersion,
			targetVersion: manifest.version,
			buildNumber: manifest.buildNumber,
			message: `target daemon started and reported v${activated.version} build ${activated.buildNumber}`,
		};
	}

	if (options.onStagedForSupervisor) {
		const supervisorScript = stageUpgradeSupervisor(options.paths);
		options.onStagedForSupervisor({
			releaseDir,
			entry: runnable.entry,
			...(previousDir ? { previousDir } : {}),
			targetVersion: manifest.version,
			targetBuildNumber: manifest.buildNumber,
			supervisorScript,
		});
		options.log?.(`staged release ${manifest.version} (build ${manifest.buildNumber}) and dispatched independent upgrade supervisor`);
		return {
			status: "upgrading",
			currentVersion,
			targetVersion: manifest.version,
			buildNumber: manifest.buildNumber,
			message: "staged and handed off to independent upgrade supervisor for activation and rollback protection",
		};
	}

	// Do NOT commit `config.buildNumber` yet: wait until the target daemon boots and calls `commitPendingUpgradeOnBoot`.
	options.log?.(`staged and verified release ${manifest.version} (build ${manifest.buildNumber}) at ${releaseDir}; awaiting daemon restart`);
	return {
		status: "upgrading",
		currentVersion,
		targetVersion: manifest.version,
		buildNumber: manifest.buildNumber,
		message: "staged and verified; restart daemon to activate and commit build",
	};
}
