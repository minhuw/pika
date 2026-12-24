import { chmod, copyFile, cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { escapeXml, writeAtomic as writeAtomicFile } from "@pika/node/setup";
import type { RtcHelperInstallResult, RtcHelperStatus } from "../shared/ipc";

export { escapeXml, writeAtomicFile };

export const RTC_HELPER_BUNDLE_NAME = "PikaRtcHelper.app";
export const RTC_HELPER_BUNDLE_ID = "dev.pika.rtc-helper";
export const RTC_HELPER_EXECUTABLE_NAME = "pika-rtc-helper";
export const DEFAULT_RTC_HELPER_VERSION = "0.9.0";

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Atomically writes a UTF-8 file using `fs/promises` (temp sibling + chmod + rename). */
export async function writeAtomicAsync(filePath: string, content: string, mode = 0o600, dirMode?: number): Promise<void> {
	await mkdir(dirname(filePath), dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		await writeFile(tmpPath, content, { encoding: "utf8", mode });
		try {
			await chmod(tmpPath, mode);
		} catch {
			// Ignore chmod failures on non-POSIX filesystems.
		}
		await rename(tmpPath, filePath);
	} catch (err) {
		await rm(tmpPath, { force: true }).catch(() => {});
		throw err;
	}
}

async function pathExistsAsync(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

/** Fixed macOS install dir so `ScreenCaptureKit` & `CGEvent` TCC grants survive runtime upgrades (RFC-005 §3.3). */
export function resolveRtcHelperInstallDir(homeDir = homedir()): string {
	return join(homeDir, "Library", "Application Support", "Pika");
}

export function resolveRtcHelperAppPath(options: { homeDir?: string; installDir?: string } = {}): string {
	return join(options.installDir ?? resolveRtcHelperInstallDir(options.homeDir), RTC_HELPER_BUNDLE_NAME);
}

export function resolveRtcHelperBinaryPath(options: { homeDir?: string; installDir?: string } = {}): string {
	return join(resolveRtcHelperAppPath(options), "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME);
}

export function renderRtcHelperInfoPlist(version = DEFAULT_RTC_HELPER_VERSION): string {
	const v = escapeXml(version.trim() || DEFAULT_RTC_HELPER_VERSION);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDevelopmentRegion</key>
\t<string>en</string>
\t<key>CFBundleExecutable</key>
\t<string>${RTC_HELPER_EXECUTABLE_NAME}</string>
\t<key>CFBundleIdentifier</key>
\t<string>${RTC_HELPER_BUNDLE_ID}</string>
\t<key>CFBundleInfoDictionaryVersion</key>
\t<string>6.0</string>
\t<key>CFBundleName</key>
\t<string>PikaRtcHelper</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>CFBundleShortVersionString</key>
\t<string>${v}</string>
\t<key>CFBundleVersion</key>
\t<string>${v}</string>
\t<key>LSBackgroundOnly</key>
\t<true/>
\t<key>LSUIElement</key>
\t<true/>
\t<key>NSHighResolutionCapable</key>
\t<true/>
\t<key>NSScreenCaptureUsageDescription</key>
\t<string>Pika RTC Helper captures desktop frames only when you explicitly enable remote desktop viewing or control.</string>
</dict>
</plist>
`;
}

export async function validateRtcHelperBundle(appPath: string): Promise<{ valid: boolean; error?: string }> {
	const execPath = join(appPath, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME);
	const plistPath = join(appPath, "Contents", "Info.plist");
	try {
		const execStat = await stat(execPath);
		if (!execStat.isFile()) return { valid: false, error: `Helper executable is not a regular file: ${execPath}` };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { valid: false, error: `Missing helper executable at ${execPath}` };
		}
		return { valid: false, error: `Unable to stat helper executable at ${execPath}` };
	}
	let plistContent: string;
	try {
		plistContent = await readFile(plistPath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { valid: false, error: `Missing Info.plist at ${plistPath}` };
		}
		return { valid: false, error: `Unable to read Info.plist at ${plistPath}` };
	}
	for (const [key, expected] of [
		["CFBundleIdentifier", RTC_HELPER_BUNDLE_ID],
		["CFBundleExecutable", RTC_HELPER_EXECUTABLE_NAME],
	] as const) {
		if (!new RegExp(`<key>${key}</key>\\s*<string>${expected.replaceAll(".", "\\.")}</string>`).test(plistContent)) {
			return { valid: false, error: `Info.plist ${key} must be ${expected}` };
		}
	}
	return { valid: true };
}

export async function inspectRtcHelperApp(
	options: { homeDir?: string; installDir?: string; platform?: NodeJS.Platform } = {},
): Promise<RtcHelperStatus> {
	const platform = options.platform ?? process.platform;
	const appPath = resolveRtcHelperAppPath(options);
	const binaryPath = resolveRtcHelperBinaryPath(options);
	const supported = platform === "darwin";
	const valid = supported && (await validateRtcHelperBundle(appPath)).valid;
	return {
		platform,
		supported,
		bundleId: RTC_HELPER_BUNDLE_ID,
		bundleName: RTC_HELPER_BUNDLE_NAME,
		appPath,
		binaryPath,
		installed: valid,
		plistValid: valid,
	};
}

export interface InstallRtcHelperOptions {
	sourceAppPath?: string;
	sourceBinaryPath?: string;
	resourcesPath?: string;
	installDir?: string;
	homeDir?: string;
	version?: string;
	platform?: NodeJS.Platform;
	nodeHome?: string;
	updateNodeConfig?: boolean;
}

async function persistRtcHelperPathInNodeConfig(nodeHome: string, binaryPath: string): Promise<void> {
	const configPath = join(nodeHome, "config.json");
	let config: Record<string, unknown> = { version: 1 };
	try {
		const raw = JSON.parse(await readFile(configPath, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${configPath} is not a valid config object`);
		const rec = raw as Record<string, unknown>;
		if (rec.version !== undefined && rec.version !== 1) {
			throw new Error(`${configPath}: unsupported schema version ${String(rec.version)} (supported: 1)`);
		}
		config = { ...rec };
		if (config.version === undefined) config.version = 1;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
	}
	config.rtcHelperPath = binaryPath;
	await writeAtomicAsync(configPath, `${JSON.stringify(config, null, 2)}\n`, 0o600, 0o700);
}

/** Atomically installs `PikaRtcHelper.app` (`dev.pika.rtc-helper`) to the fixed macOS Application Support path. */
export async function installRtcHelperApp(options: InstallRtcHelperOptions = {}): Promise<RtcHelperInstallResult> {
	const platform = options.platform ?? process.platform;
	const installDir = options.installDir ?? resolveRtcHelperInstallDir(options.homeDir);
	const appPath = resolveRtcHelperAppPath({ installDir });
	const binaryPath = resolveRtcHelperBinaryPath({ installDir });
	const fail = async (error: string, installed?: boolean): Promise<RtcHelperInstallResult> => ({
		ok: false,
		installed: installed ?? (await inspectRtcHelperApp({ installDir, platform })).installed,
		bundleId: RTC_HELPER_BUNDLE_ID,
		appPath,
		binaryPath,
		error,
	});

	if (platform !== "darwin") return fail("PikaRtcHelper.app installation is only supported on macOS.", false);

	const procResources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
	const resourcesPath = options.resourcesPath ?? (typeof procResources === "string" ? procResources : undefined);
	const bundledApp = resourcesPath ? join(resourcesPath, RTC_HELPER_BUNDLE_NAME) : undefined;
	const resolvedSourceApp = options.sourceAppPath
		? resolve(options.sourceAppPath)
		: bundledApp && (await pathExistsAsync(bundledApp))
			? resolve(bundledApp)
			: undefined;
	const resolvedSourceBinary = options.sourceBinaryPath ? resolve(options.sourceBinaryPath) : undefined;
	if (!resolvedSourceApp && !resolvedSourceBinary) {
		return fail("Bundled PikaRtcHelper.app or pika-rtc-helper binary was not found.");
	}

	await mkdir(installDir, { recursive: true });
	const stagedPath = join(
		installDir,
		`.${RTC_HELPER_BUNDLE_NAME}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
	);

	try {
		if (resolvedSourceApp) {
			const sourceCheck = await validateRtcHelperBundle(resolvedSourceApp);
			if (!sourceCheck.valid) return fail(sourceCheck.error ?? "Invalid PikaRtcHelper.app bundle.");
			await cp(resolvedSourceApp, stagedPath, { recursive: true, preserveTimestamps: true });
		} else if (resolvedSourceBinary) {
			let binStat;
			try {
				binStat = await stat(resolvedSourceBinary);
			} catch {
				binStat = null;
			}
			if (!binStat?.isFile()) {
				return fail(`Helper binary not found at ${resolvedSourceBinary}`);
			}
			const macOsDir = join(stagedPath, "Contents", "MacOS");
			await mkdir(macOsDir, { recursive: true });
			await mkdir(join(stagedPath, "Contents", "Resources"), { recursive: true });
			const stagedBin = join(macOsDir, RTC_HELPER_EXECUTABLE_NAME);
			await copyFile(resolvedSourceBinary, stagedBin);
			await chmod(stagedBin, 0o755);
			await writeFile(join(stagedPath, "Contents", "Info.plist"), renderRtcHelperInfoPlist(options.version), {
				encoding: "utf8",
				mode: 0o644,
			});
		}

		await chmod(join(stagedPath, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME), 0o755);
		const stagedCheck = await validateRtcHelperBundle(stagedPath);
		if (!stagedCheck.valid) {
			await rm(stagedPath, { recursive: true, force: true });
			return fail(stagedCheck.error ?? "Staged PikaRtcHelper.app failed validation.");
		}
		await rm(appPath, { recursive: true, force: true });
		await rename(stagedPath, appPath);
		if (options.nodeHome && options.updateNodeConfig !== false) {
			await persistRtcHelperPathInNodeConfig(options.nodeHome, binaryPath);
		}
		return { ok: true, installed: true, bundleId: RTC_HELPER_BUNDLE_ID, appPath, binaryPath };
	} catch (err) {
		await rm(stagedPath, { recursive: true, force: true }).catch(() => {
			// Best-effort cleanup of staging directory.
		});
		return fail(errorMessage(err));
	}
}
