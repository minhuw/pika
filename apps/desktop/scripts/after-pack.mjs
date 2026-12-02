import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FuseV1Options, FuseVersion, flipFuses } from "@electron/fuses";

/**
 * electron-builder `afterPack` hook:
 * 1. Copies the staged self-contained `build/pika-node` runtime (including its hoisted `node_modules`)
 *    into `pika.app/Contents/Resources/pika-node` before codesigning and notarization, bypassing
 *    electron-builder's default node_modules exclusion in extraResources.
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

	const stagedPikaNodeDir = join(packager.projectDir, "build", "pika-node");
	if (electronPlatformName === "darwin" && existsSync(stagedPikaNodeDir)) {
		const targetPikaNodeDir = join(binaryPath, "Contents", "Resources", "pika-node");
		rmSync(targetPikaNodeDir, { recursive: true, force: true });
		cpSync(stagedPikaNodeDir, targetPikaNodeDir, { recursive: true, preserveTimestamps: true });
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
