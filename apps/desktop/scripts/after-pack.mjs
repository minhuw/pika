import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FuseV1Options, FuseVersion, flipFuses } from "@electron/fuses";

function isTruthyFlag(value) {
	if (typeof value !== "string") return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true";
}

function parseExpectedLspLockfiles(catalogSource) {
	const entries = [];
	const re =
		/lockfileDirName:\s*"([^"]+)"[\s\S]*?lockfileDigests:\s*\{\s*packageJsonSha256:\s*"([0-9a-f]{64})"\s*,\s*packageLockJsonSha256:\s*"([0-9a-f]{64})"/g;
	let match;
	while ((match = re.exec(catalogSource)) !== null) {
		entries.push({
			dirName: match[1],
			packageJsonSha256: match[2],
			packageLockJsonSha256: match[3],
		});
	}
	return entries;
}

function sha256File(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function verifyBundledLspLockfiles(pikaNodeRoot) {
	const catalogPath = join(pikaNodeRoot, "packages", "pika-node", "src", "lsp-catalog.ts");
	if (!existsSync(catalogPath)) {
		throw new Error(`afterPack: bundled pika-node missing ${catalogPath}`);
	}
	const entries = parseExpectedLspLockfiles(readFileSync(catalogPath, "utf8"));
	if (entries.length === 0) {
		throw new Error(`afterPack: no bundled LSP lockfile digests found in ${catalogPath}`);
	}
	for (const entry of entries) {
		const lockDir = join(pikaNodeRoot, "packages", "pika-node", "src", "lsp-lockfiles", entry.dirName);
		const pkgPath = join(lockDir, "package.json");
		const lockPath = join(lockDir, "package-lock.json");
		if (!existsSync(pkgPath) || !existsSync(lockPath)) {
			throw new Error(`afterPack: missing bundled LSP lockfile(s) in ${lockDir}`);
		}
		const pkgDigest = sha256File(pkgPath);
		const lockDigest = sha256File(lockPath);
		if (pkgDigest !== entry.packageJsonSha256) {
			throw new Error(`afterPack: ${pkgPath} sha256 mismatch (${pkgDigest} !== ${entry.packageJsonSha256})`);
		}
		if (lockDigest !== entry.packageLockJsonSha256) {
			throw new Error(`afterPack: ${lockPath} sha256 mismatch (${lockDigest} !== ${entry.packageLockJsonSha256})`);
		}
	}
}

/**
 * electron-builder `afterPack` hook:
 * 1. Copies the staged self-contained `build/pika-node` runtime (including its hoisted `node_modules`
 *    and verified bundled LSP lockfiles) into `pika.app/Contents/Resources/pika-node` before codesigning
 *    and notarization, bypassing electron-builder's default node_modules exclusion in extraResources.
 *    When `PIKA_SKIP_STAGE_PIKA_NODE` is truthy (`1`/`true`), skips copying any leftover staging directory.
 *    When falsy on darwin (bundled build), fails hard if staging is missing or lockfile digests mismatch.
 * 2. Flips Electron runtime fuses on packaged binaries so `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`,
 *    `--inspect`, and unbundled app loading are disabled at the binary level, while ASAR integrity
 *    validation and cookie encryption are enforced.
 */
export default async function afterPack(context) {
	const { electronPlatformName, appOutDir, packager } = context;
	const productFilename = packager.appInfo.productFilename;
	const executableName = packager.executableName ?? productFilename;

	const binaryPath =
		electronPlatformName === "darwin"
			? join(appOutDir, `${productFilename}.app`)
			: electronPlatformName === "win32"
				? join(appOutDir, `${productFilename}.exe`)
				: join(appOutDir, executableName);

	if (electronPlatformName === "darwin") {
		const assetsCarSrc = join(packager.projectDir, "build", "Assets.car");
		if (!existsSync(assetsCarSrc)) {
			throw new Error(`afterPack: missing compiled macOS icon catalog at ${assetsCarSrc}`);
		}
		cpSync(assetsCarSrc, join(binaryPath, "Contents", "Resources", "Assets.car"), { force: true });
	}

	const skipStage = isTruthyFlag(process.env.PIKA_SKIP_STAGE_PIKA_NODE);
	const stagedPikaNodeDir = join(packager.projectDir, "build", "pika-node");
	if (electronPlatformName === "darwin" && !skipStage) {
		if (!existsSync(stagedPikaNodeDir)) {
			throw new Error(
				`afterPack: missing staged pika-node runtime at ${stagedPikaNodeDir} (set PIKA_SKIP_STAGE_PIKA_NODE=1 for unbundled local builds)`,
			);
		}
		const targetPikaNodeDir = join(binaryPath, "Contents", "Resources", "pika-node");
		rmSync(targetPikaNodeDir, { recursive: true, force: true });
		cpSync(stagedPikaNodeDir, targetPikaNodeDir, { recursive: true, preserveTimestamps: true });
		verifyBundledLspLockfiles(targetPikaNodeDir);
	}

	await flipFuses(binaryPath, {
		version: FuseVersion.V1,
		[FuseV1Options.RunAsNode]: false,
		[FuseV1Options.EnableCookieEncryption]: true,
		[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
		[FuseV1Options.EnableNodeCliInspectArguments]: false,
		[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
		[FuseV1Options.OnlyLoadAppFromAsar]: true,
	});
}
