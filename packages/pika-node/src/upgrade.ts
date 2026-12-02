/**
 * Bounded, monotonic, Ed25519-verified self-upgrades for `pika-node` (RFC-004 §3.1.3).
 * Never fetches release manifests or artifacts from `PIKA_URL`.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fromBase64Url, type NodeUpgradeResult } from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { BUILD_NUMBER, type Paths, VERSION } from "./paths.ts";
import type { Config } from "./store.ts";

export const DEFAULT_RELEASE_URL = "https://github.com/pika-ai/pika/releases/latest/download/pika-node-manifest.json";
export const DEFAULT_DRAIN_TIMEOUT_SEC = 300;
export const EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAbxpgVE7aZ9yJLu/C/lub9ggrn4VZaP5wMlkP97ET7k8=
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
	manifest?: ReleaseManifest;
	manifestJson?: string;
	signature: string;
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
	if (trimmed.includes("-----BEGIN")) {
		const key = createPublicKey(trimmed);
		if (key.asymmetricKeyType !== "ed25519") return undefined;
		return key;
	}
	const derBytes = fromBase64Url(trimmed) ?? Buffer.from(trimmed, "base64");
	if (derBytes.length === 0) return undefined;
	const key = createPublicKey({ key: Buffer.from(derBytes), format: "der", type: "spki" });
	if (key.asymmetricKeyType !== "ed25519") return undefined;
	return key;
}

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

	let manifestBytes: string;
	let manifest: unknown;
	if (typeof envelope.manifestJson === "string") {
		manifestBytes = envelope.manifestJson;
		try {
			manifest = JSON.parse(envelope.manifestJson) as unknown;
		} catch {
			throw new NodeError("invalid", "release manifestJson is not valid JSON");
		}
	} else if (envelope.manifest && typeof envelope.manifest === "object" && !Array.isArray(envelope.manifest)) {
		manifest = envelope.manifest;
		manifestBytes = JSON.stringify(envelope.manifest);
	} else {
		throw new NodeError("invalid", "release envelope missing manifest payload");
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
 * Fetches, verifies, drains, stages, and atomically switches `paths.runtimeLink` to a newer verified release.
 */
export async function performUpgrade(options: UpgradeOptions): Promise<NodeUpgradeResult> {
	const currentVersion = options.currentVersion ?? VERSION;
	const currentBuildNumber = options.currentBuildNumber ?? options.config.buildNumber ?? BUILD_NUMBER;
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
	const releaseDir = join(runtimeDir, "releases", `b${manifest.buildNumber}-${manifest.version}`);
	mkdirSync(releaseDir, { recursive: true, mode: 0o755 });
	writeFileSync(join(releaseDir, "artifact.bin"), artifactBytes, { mode: 0o755 });
	writeFileSync(join(releaseDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });

	mkdirSync(dirname(options.paths.runtimeLink), { recursive: true, mode: 0o700 });
	const tmpLink = `${options.paths.runtimeLink}.tmp.${process.pid}.${Date.now()}`;
	symlinkSync(releaseDir, tmpLink);
	renameSync(tmpLink, options.paths.runtimeLink);

	if (options.saveConfig) {
		options.config.buildNumber = manifest.buildNumber;
		options.saveConfig(options.config);
	}

	options.log?.(`staged release ${manifest.version} (build ${manifest.buildNumber}) at ${releaseDir}`);
	return {
		status: "upgrading",
		currentVersion,
		targetVersion: manifest.version,
		buildNumber: manifest.buildNumber,
	};
}
