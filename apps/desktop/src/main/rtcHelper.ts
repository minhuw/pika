import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { RtcHelperInstallResult, RtcHelperStatus } from "../shared/ipc";

export const RTC_HELPER_BUNDLE_NAME = "PikaRtcHelper.app";
export const RTC_HELPER_BUNDLE_ID = "dev.pika.rtc-helper";
export const RTC_HELPER_EXECUTABLE_NAME = "pika-rtc-helper";
export const DEFAULT_RTC_HELPER_VERSION = "0.1.0";

function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function writeAtomicFile(filePath: string, content: string, mode = 0o600): void {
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

/**
 * Fixed macOS install parent directory so `ScreenCaptureKit` & `CGEvent` TCC grants
 * survive `pika-node` runtime symlink upgrades (RFC-005 §3.3).
 */
export function resolveRtcHelperInstallDir(homeDir = homedir()): string {
	return join(homeDir, "Library", "Application Support", "Pika");
}

export function resolveRtcHelperAppPath(options: { homeDir?: string; installDir?: string } = {}): string {
	const installDir = options.installDir ?? resolveRtcHelperInstallDir(options.homeDir);
	return join(installDir, RTC_HELPER_BUNDLE_NAME);
}

export function resolveRtcHelperBinaryPath(options: { homeDir?: string; installDir?: string } = {}): string {
	return join(resolveRtcHelperAppPath(options), "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME);
}

/**
 * Generates `Contents/Info.plist` for `PikaRtcHelper.app` (`CFBundleIdentifier = dev.pika.rtc-helper`),
 * matching `crates/pika-rtc-helper/scripts/package-macos-app.sh`.
 */
export function renderRtcHelperInfoPlist(version = DEFAULT_RTC_HELPER_VERSION): string {
	const cleanVersion = escapeXml(version.trim() || DEFAULT_RTC_HELPER_VERSION);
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
\t<string>${cleanVersion}</string>
\t<key>CFBundleVersion</key>
\t<string>${cleanVersion}</string>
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

export function validateRtcHelperBundle(appPath: string): { valid: boolean; error?: string } {
	const execPath = join(appPath, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME);
	const plistPath = join(appPath, "Contents", "Info.plist");

	if (!existsSync(execPath)) {
		return { valid: false, error: `Missing helper executable at ${execPath}` };
	}
	try {
		if (!statSync(execPath).isFile()) {
			return { valid: false, error: `Helper executable is not a regular file: ${execPath}` };
		}
	} catch {
		return { valid: false, error: `Unable to stat helper executable at ${execPath}` };
	}

	if (!existsSync(plistPath)) {
		return { valid: false, error: `Missing Info.plist at ${plistPath}` };
	}
	let plistContent: string;
	try {
		plistContent = readFileSync(plistPath, "utf8");
	} catch {
		return { valid: false, error: `Unable to read Info.plist at ${plistPath}` };
	}

	const hasBundleId = new RegExp(`<key>CFBundleIdentifier</key>\\s*<string>${RTC_HELPER_BUNDLE_ID.replaceAll(".", "\\.")}</string>`).test(
		plistContent,
	);
	if (!hasBundleId) {
		return {
			valid: false,
			error: `Info.plist CFBundleIdentifier must be ${RTC_HELPER_BUNDLE_ID}`,
		};
	}

	const hasExecutable = new RegExp(`<key>CFBundleExecutable</key>\\s*<string>${RTC_HELPER_EXECUTABLE_NAME}</string>`).test(plistContent);
	if (!hasExecutable) {
		return {
			valid: false,
			error: `Info.plist CFBundleExecutable must be ${RTC_HELPER_EXECUTABLE_NAME}`,
		};
	}

	return { valid: true };
}

export function inspectRtcHelperApp(options: { homeDir?: string; installDir?: string; platform?: NodeJS.Platform } = {}): RtcHelperStatus {
	const platform = options.platform ?? process.platform;
	const appPath = resolveRtcHelperAppPath(options);
	const binaryPath = resolveRtcHelperBinaryPath(options);
	const supported = platform === "darwin";
	if (!supported) {
		return {
			platform,
			supported: false,
			bundleId: RTC_HELPER_BUNDLE_ID,
			bundleName: RTC_HELPER_BUNDLE_NAME,
			appPath,
			binaryPath,
			installed: false,
			plistValid: false,
		};
	}

	const check = validateRtcHelperBundle(appPath);
	return {
		platform,
		supported: true,
		bundleId: RTC_HELPER_BUNDLE_ID,
		bundleName: RTC_HELPER_BUNDLE_NAME,
		appPath,
		binaryPath,
		installed: check.valid,
		plistValid: check.valid,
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

function persistRtcHelperPathInNodeConfig(nodeHome: string, binaryPath: string): void {
	const configPath = join(nodeHome, "config.json");
	let config: Record<string, unknown> = { version: 1 };
	if (existsSync(configPath)) {
		const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new Error(`${configPath} is not a valid config object`);
		}
		config = { ...(raw as Record<string, unknown>) };
		if (config.version === undefined) {
			config.version = 1;
		}
	}
	config.rtcHelperPath = binaryPath;
	writeAtomicFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

/**
 * Installs `PikaRtcHelper.app` (`CFBundleIdentifier = dev.pika.rtc-helper`) atomically
 * to the fixed macOS path `~/Library/Application Support/Pika/PikaRtcHelper.app` so
 * `ScreenCaptureKit` & `CGEvent` TCC grants persist across `pika-node` upgrades.
 */
export function installRtcHelperApp(options: InstallRtcHelperOptions = {}): RtcHelperInstallResult {
	const platform = options.platform ?? process.platform;
	const installDir = options.installDir ?? resolveRtcHelperInstallDir(options.homeDir);
	const appPath = resolveRtcHelperAppPath({ installDir });
	const binaryPath = resolveRtcHelperBinaryPath({ installDir });

	if (platform !== "darwin") {
		return {
			ok: false,
			installed: false,
			bundleId: RTC_HELPER_BUNDLE_ID,
			appPath,
			binaryPath,
			error: "PikaRtcHelper.app installation is only supported on macOS.",
		};
	}

	const resourcesPath =
		options.resourcesPath ??
		(typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
			? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
			: undefined);

	const bundledAppCandidate = resourcesPath ? join(resourcesPath, RTC_HELPER_BUNDLE_NAME) : undefined;
	const resolvedSourceApp = options.sourceAppPath
		? resolve(options.sourceAppPath)
		: bundledAppCandidate && existsSync(bundledAppCandidate)
			? resolve(bundledAppCandidate)
			: undefined;
	const resolvedSourceBinary = options.sourceBinaryPath ? resolve(options.sourceBinaryPath) : undefined;

	if (!resolvedSourceApp && !resolvedSourceBinary) {
		return {
			ok: false,
			installed: inspectRtcHelperApp({ installDir, platform }).installed,
			bundleId: RTC_HELPER_BUNDLE_ID,
			appPath,
			binaryPath,
			error: "Bundled PikaRtcHelper.app or pika-rtc-helper binary was not found.",
		};
	}

	mkdirSync(installDir, { recursive: true });
	const stagedPath = join(
		installDir,
		`.${RTC_HELPER_BUNDLE_NAME}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
	);

	try {
		if (resolvedSourceApp) {
			const sourceCheck = validateRtcHelperBundle(resolvedSourceApp);
			if (!sourceCheck.valid) {
				return {
					ok: false,
					installed: inspectRtcHelperApp({ installDir, platform }).installed,
					bundleId: RTC_HELPER_BUNDLE_ID,
					appPath,
					binaryPath,
					error: sourceCheck.error ?? "Invalid PikaRtcHelper.app bundle.",
				};
			}
			cpSync(resolvedSourceApp, stagedPath, { recursive: true, preserveTimestamps: true });
		} else if (resolvedSourceBinary) {
			if (!existsSync(resolvedSourceBinary) || !statSync(resolvedSourceBinary).isFile()) {
				return {
					ok: false,
					installed: inspectRtcHelperApp({ installDir, platform }).installed,
					bundleId: RTC_HELPER_BUNDLE_ID,
					appPath,
					binaryPath,
					error: `Helper binary not found at ${resolvedSourceBinary}`,
				};
			}
			const macOsDir = join(stagedPath, "Contents", "MacOS");
			const resourcesDir = join(stagedPath, "Contents", "Resources");
			mkdirSync(macOsDir, { recursive: true });
			mkdirSync(resourcesDir, { recursive: true });
			const stagedBin = join(macOsDir, RTC_HELPER_EXECUTABLE_NAME);
			copyFileSync(resolvedSourceBinary, stagedBin);
			chmodSync(stagedBin, 0o755);
			writeFileSync(join(stagedPath, "Contents", "Info.plist"), renderRtcHelperInfoPlist(options.version), {
				encoding: "utf8",
				mode: 0o644,
			});
		}

		const stagedBin = join(stagedPath, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME);
		chmodSync(stagedBin, 0o755);

		const stagedCheck = validateRtcHelperBundle(stagedPath);
		if (!stagedCheck.valid) {
			rmSync(stagedPath, { recursive: true, force: true });
			return {
				ok: false,
				installed: inspectRtcHelperApp({ installDir, platform }).installed,
				bundleId: RTC_HELPER_BUNDLE_ID,
				appPath,
				binaryPath,
				error: stagedCheck.error ?? "Staged PikaRtcHelper.app failed validation.",
			};
		}

		if (existsSync(appPath)) {
			rmSync(appPath, { recursive: true, force: true });
		}
		renameSync(stagedPath, appPath);

		if (options.nodeHome && options.updateNodeConfig !== false) {
			persistRtcHelperPathInNodeConfig(options.nodeHome, binaryPath);
		}

		return {
			ok: true,
			installed: true,
			bundleId: RTC_HELPER_BUNDLE_ID,
			appPath,
			binaryPath,
		};
	} catch (err) {
		try {
			rmSync(stagedPath, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of staging directory.
		}
		return {
			ok: false,
			installed: inspectRtcHelperApp({ installDir, platform }).installed,
			bundleId: RTC_HELPER_BUNDLE_ID,
			appPath,
			binaryPath,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
