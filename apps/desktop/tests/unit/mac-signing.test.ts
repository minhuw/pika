import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface ParsedCliArgs {
	mode: "dir" | "dist";
	requireNotarize: boolean;
	noNotarize: boolean;
	fast: boolean;
	noOp: boolean;
	dryRun: boolean;
	arch: "arm64" | "x64" | "universal" | null;
	install: boolean;
	noLaunch: boolean;
	noRestartNode: boolean;
	dest: string | null;
	help: boolean;
}

type ApiKeySource = "APPLE_API_KEY" | "APPLE_API_KEY_CONTENT" | "APPLE_API_KEY_BASE64";

interface NotarizationConfig {
	mode: "none" | "api-key" | "apple-id" | "keychain-profile";
	apiKeySource?: ApiKeySource;
	label: string;
	vars: string[];
}

interface BuildPlan {
	mode: "dir" | "dist";
	arch: "arm64" | "x64" | "universal" | null;
	configFile: string;
	fast: boolean;
	notarize: boolean;
	notarizeMode: "none" | "disabled" | "skipped-dir" | "api-key" | "apple-id" | "keychain-profile";
	apiKeySource: ApiKeySource | null;
	reason: string;
	credentialVars: string[];
	args: string[];
}

interface MaterializedApiKey {
	dirPath: string;
	keyPath: string;
	cleanup: () => void;
}

interface OnePasswordPaths {
	repoRoot?: string;
	cwd?: string;
	envFile?: string;
	withSecretsScript?: string;
	exists?: (path: string) => boolean;
}

interface BuildMacModule {
	MAC_CONFIG_FILE: string;
	API_KEY_SOURCE_ENV_VARS: readonly string[];
	API_KEY_METADATA_ENV_VARS: readonly string[];
	API_KEY_ENV_VARS: readonly string[];
	APPLE_ID_ENV_VARS: readonly string[];
	KEYCHAIN_PROFILE_ENV_VARS: readonly string[];
	isCiEnv: (env?: Record<string, string | undefined>) => boolean;
	resolveOnePasswordEnvFile: (
		env?: Record<string, string | undefined>,
		options?: { repoRoot?: string; cwd?: string; exists?: (path: string) => boolean },
	) => string;
	shouldUseOnePassword: (parsed?: Partial<ParsedCliArgs>, env?: Record<string, string | undefined>, paths?: OnePasswordPaths) => boolean;
	buildOnePasswordReexecArgs: (options: { scriptPath?: string; argv?: string[]; envFile?: string | null; nodePath?: string }) => string[];
	parseCliArgs: (argv: string[]) => ParsedCliArgs;
	parseInlineAppleApiKey: (source: string, rawValue: string) => string;
	materializeAppleApiKeyFile: (source: string, rawValue: string, options?: { baseDir?: string }) => MaterializedApiKey;
	detectNotarizationConfig: (env?: Record<string, string | undefined>) => NotarizationConfig;
	buildElectronBuilderArgs: (options: { mode: string; notarize: boolean; fast?: boolean; arch?: string | null; configFile?: string }) => string[];
	resolveBuildPlan: (
		options: {
			mode?: string;
			requireNotarize?: boolean;
			noNotarize?: boolean;
			fast?: boolean;
			arch?: string | null;
		},
		env?: Record<string, string | undefined>,
	) => BuildPlan;
	withPreparedBuildEnv: <T>(
		plan: BuildPlan,
		env: Record<string, string | undefined>,
		runner: (childEnv: Record<string, string | undefined>, cleanup?: () => void) => T | Promise<T>,
		options?: { tempBaseDir?: string },
	) => Promise<T>;
	formatUsage: () => string;
	RTC_HELPER_BUNDLE_NAME: string;
	RTC_HELPER_BUNDLE_ID: string;
	stageRtcHelperApp: (options?: { appRoot?: string; repoRoot?: string; env?: Record<string, string | undefined>; version?: string }) => {
		staged: boolean;
		appPath: string;
		bundleId: string;
		source: { kind: "app" | "binary"; path: string } | null;
		cleanup: () => void;
	};
	pruneStagedPikaNode: (stageDir: string, arch?: string) => void;
	writeWorkspacePackageShim: (options: {
		pkgName: string;
		stagedPkgDir: string;
		shimDir: string;
		relativePackagesDir: string;
	}) => Record<string, string>;
	main: (
		argv?: string[],
		env?: Record<string, string | undefined>,
		options?: {
			scriptPath?: string;
			appRoot?: string;
			repoRoot?: string;
			cwd?: string;
			withSecretsScript?: string;
			envFile?: string;
			builderBin?: string;
			tempBaseDir?: string;
			platform?: string;
			installFn?: (options: Record<string, unknown>) => Promise<unknown>;
		},
	) => Promise<number>;
}

interface InstallMacModule {
	APP_BUNDLE_NAME: string;
	LAUNCHD_LABEL: string;
	parseInstallArgs: (argv: string[]) => {
		source: string | null;
		dest: string | null;
		arch: "arm64" | "x64" | "universal" | null;
		launch: boolean;
		verify: boolean;
		restartNode: boolean;
		forceRestartNode: boolean;
		dryRun: boolean;
		help: boolean;
	};
	formatInstallUsage: () => string;
	getDistAppCandidates: (options?: { appRoot?: string; arch?: string | null; hostArch?: string }) => string[];
	resolveSourceAppPath: (options?: {
		source?: string | null;
		appRoot?: string;
		arch?: string | null;
		hostArch?: string;
		cwd?: string;
		homeDir?: string;
		exists?: (path: string) => boolean;
	}) => string;
	resolveDestAppPath: (options?: { dest?: string | null; cwd?: string; homeDir?: string }) => string;
	findAppProcesses: (psOutput: string, appPathOrPaths: string | string[]) => { mainPids: number[]; allPids: number[] };
	atomicSwapAppBundle: (
		sourcePath: string,
		destPath: string,
		options?: {
			execFn?: (file: string, args: string[]) => string;
			exists?: (path: string) => boolean;
			mkdir?: typeof mkdirSync;
			rename?: (oldPath: string, newPath: string) => void;
			rm?: typeof rmSync;
			now?: () => number;
			pid?: number;
			deferBackupCleanup?: boolean;
			log?: (msg: string) => void;
		},
	) => {
		stagingPath: string;
		backupPath: string;
		replacedExisting: boolean;
		cleanupBackup: () => { removed: boolean; skipped?: boolean; error?: string };
	};
	restartLocalNodeLaunchAgent: (options?: {
		homeDir?: string;
		nodeHome?: string;
		uid?: number;
		destPath?: string | null;
		forceRestartNode?: boolean;
		exists?: (path: string) => boolean;
		readFile?: (path: string, encoding: BufferEncoding) => string;
		writeFile?: (path: string, data: string, encoding: BufferEncoding) => void;
		execFn?: (file: string, args: string[]) => string;
		isPidAlive?: (pid: number) => boolean;
		probeSocket?: (socketPath: string) => Promise<{ reachable: boolean; activeRuns?: number }>;
		log?: (msg: string) => void;
	}) => Promise<{
		restarted: boolean;
		reason?: string;
		serviceTarget?: string;
		reloaded?: boolean;
		activeRuns?: number;
		deferred?: boolean;
		plistUpdated?: boolean;
		plistUpdateDeferred?: boolean;
	}>;
	installMacApp: (options?: Record<string, unknown>) => Promise<{
		sourcePath: string;
		destPath: string;
		dryRun: boolean;
		replacedExisting?: boolean;
		backupCleanup?: { removed: boolean; skipped?: boolean; error?: string };
		launched?: boolean;
		nodeRestart?: { restarted: boolean; reason?: string };
	}>;
}

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, "../..");
const buildMacScriptPath = resolve(desktopRoot, "scripts", "build-mac.mjs");
const installMacScriptPath = resolve(desktopRoot, "scripts", "install-mac.mjs");

const buildMac = (await import(pathToFileURL(buildMacScriptPath).href)) as BuildMacModule;
const installMac = (await import(pathToFileURL(installMacScriptPath).href)) as InstallMacModule;

type YamlScalar = string | boolean | null;
type YamlValue = YamlScalar | YamlScalar[] | Record<string, YamlScalar | YamlScalar[]>;

function parseYamlScalar(raw: string): YamlScalar {
	const trimmed = raw.trim();
	if (trimmed === "null" || trimmed === "~") return null;
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/**
 * Minimal zero-dependency parser for the flat/two-level electron-builder YAML files in `apps/desktop/`.
 */
function parseSimpleBuilderYaml(source: string): Record<string, YamlValue> {
	const result: Record<string, YamlValue> = {};
	let topKey: string | null = null;
	let nestedListKey: string | null = null;

	for (const rawLine of source.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

		const indent = rawLine.length - rawLine.trimStart().length;

		if (indent === 0) {
			nestedListKey = null;
			const match = trimmed.match(/^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/);
			if (!match) continue;
			const key = match[1]!;
			const val = (match[2] ?? "").trim();
			topKey = key;
			if (val.length === 0) {
				result[key] = {};
			} else {
				result[key] = parseYamlScalar(val);
			}
			continue;
		}

		if (indent === 2 && topKey !== null) {
			if (trimmed.startsWith("- ")) {
				const item = parseYamlScalar(trimmed.slice(2));
				if (!Array.isArray(result[topKey])) {
					result[topKey] = [];
				}
				(result[topKey] as YamlScalar[]).push(item);
				nestedListKey = null;
				continue;
			}
			const match = trimmed.match(/^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/);
			if (!match) continue;
			const subKey = match[1]!;
			const subVal = (match[2] ?? "").trim();
			const parent = result[topKey];
			if (parent === null || typeof parent !== "object" || Array.isArray(parent)) continue;
			if (subVal.length === 0) {
				parent[subKey] = [];
				nestedListKey = subKey;
			} else {
				parent[subKey] = parseYamlScalar(subVal);
				nestedListKey = null;
			}
			continue;
		}

		if (indent === 4 && topKey !== null && nestedListKey !== null && trimmed.startsWith("- ")) {
			const parent = result[topKey];
			if (parent !== null && typeof parent === "object" && !Array.isArray(parent)) {
				const list = parent[nestedListKey];
				if (Array.isArray(list)) {
					list.push(parseYamlScalar(trimmed.slice(2)));
				}
			}
		}
	}

	return result;
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function withTempDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const FAKE_PEM_BODY = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgFAKEKEYDATA1234567890";
const FAKE_P8_PEM = `-----BEGIN PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END PRIVATE KEY-----\n`;
const FAKE_P8_ESCAPED = `-----BEGIN PRIVATE KEY-----\\n${FAKE_PEM_BODY}\\n-----END PRIVATE KEY-----`;
const FAKE_P8_BASE64 = Buffer.from(FAKE_P8_PEM, "utf8").toString("base64");

const FULL_API_KEY_ENV = {
	APPLE_API_KEY: "/tmp/AuthKey_ABC123DEF4.p8",
	APPLE_API_KEY_ID: "ABC123DEF4",
	APPLE_API_ISSUER: "12345678-1234-1234-1234-1234567890ab",
};

const FULL_API_KEY_CONTENT_ENV = {
	APPLE_API_KEY_CONTENT: FAKE_P8_PEM,
	APPLE_API_KEY_ID: "ABC123DEF4",
	APPLE_API_ISSUER: "12345678-1234-1234-1234-1234567890ab",
};

const FULL_API_KEY_BASE64_ENV = {
	APPLE_API_KEY_BASE64: FAKE_P8_BASE64,
	APPLE_API_KEY_ID: "ABC123DEF4",
	APPLE_API_ISSUER: "12345678-1234-1234-1234-1234567890ab",
};

const FULL_APPLE_ID_ENV = {
	APPLE_ID: "release@example.com",
	APPLE_APP_SPECIFIC_PASSWORD: "abcd-efgh-ijkl-mnop",
	APPLE_TEAM_ID: "TEAM123456",
};

describe("macOS notarization credential detection", () => {
	it("returns none when no notarization env vars are set or values are blank", () => {
		expect(buildMac.detectNotarizationConfig({})).toEqual({
			mode: "none",
			label: "none",
			vars: [],
		});
		expect(
			buildMac.detectNotarizationConfig({
				APPLE_API_KEY: "   ",
				APPLE_API_KEY_CONTENT: "  ",
				APPLE_API_KEY_BASE64: "\n",
				APPLE_ID: "",
				APPLE_TEAM_ID: "\t",
			}),
		).toEqual({
			mode: "none",
			label: "none",
			vars: [],
		});
	});

	it("detects App Store Connect API key credentials from file path, raw PEM content, or base64", () => {
		const pathConfig = buildMac.detectNotarizationConfig(FULL_API_KEY_ENV);
		expect(pathConfig.mode).toBe("api-key");
		expect(pathConfig.apiKeySource).toBe("APPLE_API_KEY");
		expect(pathConfig.vars).toEqual(["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);

		const contentConfig = buildMac.detectNotarizationConfig(FULL_API_KEY_CONTENT_ENV);
		expect(contentConfig.mode).toBe("api-key");
		expect(contentConfig.apiKeySource).toBe("APPLE_API_KEY_CONTENT");
		expect(contentConfig.vars).toEqual(["APPLE_API_KEY_CONTENT", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);

		const escapedContentConfig = buildMac.detectNotarizationConfig({
			...FULL_API_KEY_CONTENT_ENV,
			APPLE_API_KEY_CONTENT: FAKE_P8_ESCAPED,
		});
		expect(escapedContentConfig.mode).toBe("api-key");
		expect(escapedContentConfig.apiKeySource).toBe("APPLE_API_KEY_CONTENT");

		const wrappedBase64 = `${FAKE_P8_BASE64.slice(0, 32)}\n${FAKE_P8_BASE64.slice(32)}`;
		const base64Config = buildMac.detectNotarizationConfig({
			...FULL_API_KEY_BASE64_ENV,
			APPLE_API_KEY_BASE64: wrappedBase64,
		});
		expect(base64Config.mode).toBe("api-key");
		expect(base64Config.apiKeySource).toBe("APPLE_API_KEY_BASE64");
		expect(base64Config.vars).toEqual(["APPLE_API_KEY_BASE64", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
	});

	it("allows APPLE_TEAM_ID to coexist alongside a complete API key credential set", () => {
		expect(
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_ENV,
				APPLE_TEAM_ID: "TEAM123456",
			}).mode,
		).toBe("api-key");
		expect(
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_CONTENT_ENV,
				APPLE_TEAM_ID: "TEAM123456",
			}).mode,
		).toBe("api-key");
	});

	it("detects Apple ID + app-specific password + team ID credentials", () => {
		const config = buildMac.detectNotarizationConfig(FULL_APPLE_ID_ENV);
		expect(config.mode).toBe("apple-id");
		expect(config.vars).toEqual(["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]);
	});

	it("detects notarytool Keychain profile credentials", () => {
		expect(buildMac.detectNotarizationConfig({ APPLE_KEYCHAIN_PROFILE: "pika-notary" })).toMatchObject({
			mode: "keychain-profile",
			vars: ["APPLE_KEYCHAIN_PROFILE"],
		});
		expect(
			buildMac.detectNotarizationConfig({
				APPLE_KEYCHAIN_PROFILE: "pika-notary",
				APPLE_KEYCHAIN: "/tmp/notary.keychain-db",
			}),
		).toMatchObject({
			mode: "keychain-profile",
			vars: ["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"],
		});
	});

	it("fails fast when multiple App Store Connect API key sources are set simultaneously", () => {
		expect(() =>
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_ENV,
				APPLE_API_KEY_CONTENT: FAKE_P8_PEM,
			}),
		).toThrow(/Conflicting App Store Connect API key sources.*APPLE_API_KEY, APPLE_API_KEY_CONTENT/);

		expect(() =>
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_ENV,
				APPLE_API_KEY_BASE64: FAKE_P8_BASE64,
			}),
		).toThrow(/Conflicting App Store Connect API key sources.*APPLE_API_KEY, APPLE_API_KEY_BASE64/);

		expect(() =>
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_CONTENT_ENV,
				APPLE_API_KEY_BASE64: FAKE_P8_BASE64,
			}),
		).toThrow(/Conflicting App Store Connect API key sources.*APPLE_API_KEY_CONTENT, APPLE_API_KEY_BASE64/);

		expect(() =>
			buildMac.detectNotarizationConfig({
				APPLE_API_KEY: "/tmp/key.p8",
				APPLE_API_KEY_CONTENT: FAKE_P8_PEM,
				APPLE_API_KEY_BASE64: FAKE_P8_BASE64,
			}),
		).toThrow(/Conflicting App Store Connect API key sources.*APPLE_API_KEY, APPLE_API_KEY_CONTENT, APPLE_API_KEY_BASE64/);
	});

	it("fails fast on partial App Store Connect API key credentials", () => {
		expect(() => buildMac.detectNotarizationConfig({ APPLE_API_KEY: "/tmp/key.p8" })).toThrow(
			/Incomplete App Store Connect API key.*missing APPLE_API_KEY_ID, APPLE_API_ISSUER/,
		);
		expect(() =>
			buildMac.detectNotarizationConfig({
				APPLE_API_KEY: "/tmp/key.p8",
				APPLE_API_KEY_ID: "ABC123DEF4",
			}),
		).toThrow(/Incomplete App Store Connect API key.*missing APPLE_API_ISSUER/);
		expect(() => buildMac.detectNotarizationConfig({ APPLE_API_KEY_CONTENT: FAKE_P8_PEM })).toThrow(
			/Incomplete App Store Connect API key.*set APPLE_API_KEY_CONTENT.*missing APPLE_API_KEY_ID, APPLE_API_ISSUER/,
		);
		expect(() =>
			buildMac.detectNotarizationConfig({
				APPLE_API_KEY_BASE64: FAKE_P8_BASE64,
				APPLE_API_KEY_ID: "ABC123DEF4",
			}),
		).toThrow(/Incomplete App Store Connect API key.*set APPLE_API_KEY_BASE64, APPLE_API_KEY_ID.*missing APPLE_API_ISSUER/);
		expect(() => buildMac.detectNotarizationConfig({ APPLE_API_ISSUER: "issuer-uuid" })).toThrow(
			/Incomplete App Store Connect API key.*missing APPLE_API_KEY, APPLE_API_KEY_ID/,
		);
	});

	it("rejects invalid PEM content and invalid base64 without echoing secret values", () => {
		const secretSentinel = "SECRET_UNEXPECTED_VALUE_99999";

		expect(() =>
			buildMac.detectNotarizationConfig({
				APPLE_API_KEY_CONTENT: secretSentinel,
				APPLE_API_KEY_ID: "ABC123DEF4",
				APPLE_API_ISSUER: "issuer-uuid",
			}),
		).toThrow(/Invalid APPLE_API_KEY_CONTENT.*BEGIN PRIVATE KEY/);

		try {
			buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", secretSentinel);
			expect.unreachable("should have rejected non-PEM content");
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			expect(msg).not.toContain(secretSentinel);
		}

		expect(() => buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", "op://Pika/Apple Notary/private_key")).toThrow(
			/Invalid APPLE_API_KEY_CONTENT/,
		);
		expect(() =>
			buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", "-----BEGIN CERTIFICATE-----\nMIIFAKE\n-----END CERTIFICATE-----"),
		).toThrow(/Invalid APPLE_API_KEY_CONTENT/);
		expect(() =>
			buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", "-----BEGIN PRIVATE KEY-----\n   \n-----END PRIVATE KEY-----"),
		).toThrow(/Invalid APPLE_API_KEY_CONTENT.*empty/);
		expect(() =>
			buildMac.parseInlineAppleApiKey(
				"APPLE_API_KEY_CONTENT",
				"-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----\nBBB\n-----END PRIVATE KEY-----",
			),
		).toThrow(/Invalid APPLE_API_KEY_CONTENT.*single/);

		expect(() => buildMac.parseInlineAppleApiKey("APPLE_API_KEY_BASE64", "!!!not-base64!!!")).toThrow(
			/Invalid APPLE_API_KEY_BASE64.*base64/,
		);
		expect(() =>
			buildMac.parseInlineAppleApiKey("APPLE_API_KEY_BASE64", Buffer.from("just plain text", "utf8").toString("base64")),
		).toThrow(/Invalid APPLE_API_KEY_BASE64.*BEGIN PRIVATE KEY/);
	});

	it("normalizes single-line space-collapsed PEM fields (e.g. from 1Password password/text fields) to 64-char wrapped PEM", () => {
		const b64Body = "A".repeat(64) + "B".repeat(64) + "C".repeat(12);
		const collapsed = `-----BEGIN PRIVATE KEY----- ${b64Body.slice(0, 64)} ${b64Body.slice(64, 128)} ${b64Body.slice(128)} -----END PRIVATE KEY-----`;
		const normalized = buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", collapsed);
		expect(normalized).toBe(
			`-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\n${"B".repeat(64)}\n${"C".repeat(12)}\n-----END PRIVATE KEY-----\n`,
		);
	});

	it("fails fast on partial Apple ID or Keychain credentials", () => {
		expect(() => buildMac.detectNotarizationConfig({ APPLE_ID: "dev@example.com" })).toThrow(
			/Incomplete Apple ID.*missing APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID/,
		);
		expect(() =>
			buildMac.detectNotarizationConfig({
				APPLE_ID: "dev@example.com",
				APPLE_APP_SPECIFIC_PASSWORD: "xxxx-xxxx-xxxx-xxxx",
			}),
		).toThrow(/Incomplete Apple ID.*missing APPLE_TEAM_ID/);
		expect(() => buildMac.detectNotarizationConfig({ APPLE_TEAM_ID: "TEAM123456" })).toThrow(
			/Incomplete Apple ID.*missing APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD/,
		);
		expect(() => buildMac.detectNotarizationConfig({ APPLE_KEYCHAIN: "/tmp/notary.keychain-db" })).toThrow(
			/Incomplete Keychain.*missing APPLE_KEYCHAIN_PROFILE/,
		);
	});

	it("fails fast when conflicting notarization credential sets are both configured", () => {
		expect(() =>
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_ENV,
				...FULL_APPLE_ID_ENV,
			}),
		).toThrow(/Conflicting notarization credentials.*api-key and apple-id/);
		expect(() =>
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_CONTENT_ENV,
				...FULL_APPLE_ID_ENV,
			}),
		).toThrow(/Conflicting notarization credentials.*api-key and apple-id/);
		expect(() =>
			buildMac.detectNotarizationConfig({
				...FULL_API_KEY_ENV,
				APPLE_KEYCHAIN_PROFILE: "pika-notary",
			}),
		).toThrow(/Conflicting notarization credentials.*api-key and keychain-profile/);
	});
});

describe("inline .p8 temp file materialization and guaranteed cleanup", () => {
	it("writes normalized PEM from APPLE_API_KEY_CONTENT (including escaped \\n) and APPLE_API_KEY_BASE64 to a 0600 file inside a 0700 dir and cleans up", () => {
		withTempDir("pika-mac-p8-test-", (baseDir) => {
			const fromEscaped = buildMac.materializeAppleApiKeyFile("APPLE_API_KEY_CONTENT", FAKE_P8_ESCAPED, { baseDir });
			try {
				expect(existsSync(fromEscaped.dirPath)).toBe(true);
				expect(existsSync(fromEscaped.keyPath)).toBe(true);
				expect(statSync(fromEscaped.dirPath).mode & 0o777).toBe(0o700);
				expect(statSync(fromEscaped.keyPath).mode & 0o777).toBe(0o600);
				expect(readFileSync(fromEscaped.keyPath, "utf8")).toBe(FAKE_P8_PEM);
			} finally {
				fromEscaped.cleanup();
				fromEscaped.cleanup(); // idempotent
			}
			expect(existsSync(fromEscaped.keyPath)).toBe(false);
			expect(existsSync(fromEscaped.dirPath)).toBe(false);

			const fromBase64 = buildMac.materializeAppleApiKeyFile("APPLE_API_KEY_BASE64", `${FAKE_P8_BASE64}\r\n`, { baseDir });
			try {
				expect(statSync(fromBase64.dirPath).mode & 0o777).toBe(0o700);
				expect(statSync(fromBase64.keyPath).mode & 0o777).toBe(0o600);
				expect(readFileSync(fromBase64.keyPath, "utf8")).toBe(FAKE_P8_PEM);
			} finally {
				fromBase64.cleanup();
			}
			expect(existsSync(fromBase64.dirPath)).toBe(false);
			expect(readdirSync(baseDir)).toEqual([]);
		});
	});

	it("does not leave any temp directory behind when PEM validation fails", () => {
		withTempDir("pika-mac-p8-invalid-", (baseDir) => {
			expect(() => buildMac.materializeAppleApiKeyFile("APPLE_API_KEY_CONTENT", "not-a-pem", { baseDir })).toThrow(
				/Invalid APPLE_API_KEY_CONTENT/,
			);
			expect(readdirSync(baseDir)).toEqual([]);
		});
	});

	it("sets APPLE_API_KEY only in child env, strips inline key vars, and cleans up on both success and failure", async () => {
		await withTempDirAsync("pika-mac-prepared-env-", async (tempBaseDir) => {
			const callerEnv: Record<string, string | undefined> = { ...FULL_API_KEY_CONTENT_ENV };
			const plan = buildMac.resolveBuildPlan({ mode: "dist" }, callerEnv);

			let observedKeyPath = "";
			await buildMac.withPreparedBuildEnv(
				plan,
				callerEnv,
				(childEnv) => {
					observedKeyPath = childEnv.APPLE_API_KEY ?? "";
					expect(observedKeyPath).toMatch(/AuthKey\.p8$/);
					expect(existsSync(observedKeyPath)).toBe(true);
					expect(statSync(observedKeyPath).mode & 0o777).toBe(0o600);
					expect(statSync(dirname(observedKeyPath)).mode & 0o777).toBe(0o700);
					expect(readFileSync(observedKeyPath, "utf8")).toBe(FAKE_P8_PEM);
					expect(childEnv.APPLE_API_KEY_CONTENT).toBeUndefined();
					expect(childEnv.APPLE_API_KEY_BASE64).toBeUndefined();
					expect(childEnv.APPLE_API_KEY_ID).toBe("ABC123DEF4");
					expect(childEnv.APPLE_API_ISSUER).toBe("12345678-1234-1234-1234-1234567890ab");
				},
				{ tempBaseDir },
			);

			expect(existsSync(observedKeyPath)).toBe(false);
			expect(readdirSync(tempBaseDir)).toEqual([]);
			expect(callerEnv.APPLE_API_KEY).toBeUndefined();
			expect(callerEnv.APPLE_API_KEY_CONTENT).toBe(FAKE_P8_PEM);

			let failedKeyPath = "";
			const base64Env: Record<string, string | undefined> = { ...FULL_API_KEY_BASE64_ENV };
			const base64Plan = buildMac.resolveBuildPlan({ mode: "dist" }, base64Env);
			await expect(
				buildMac.withPreparedBuildEnv(
					base64Plan,
					base64Env,
					(childEnv) => {
						failedKeyPath = childEnv.APPLE_API_KEY ?? "";
						expect(existsSync(failedKeyPath)).toBe(true);
						throw new Error("simulated electron-builder failure");
					},
					{ tempBaseDir },
				),
			).rejects.toThrow("simulated electron-builder failure");

			expect(existsSync(failedKeyPath)).toBe(false);
			expect(readdirSync(tempBaseDir)).toEqual([]);

			const rawPemInPathEnv: Record<string, string | undefined> = {
				APPLE_API_KEY: FAKE_P8_PEM,
				APPLE_API_KEY_ID: "ABC123DEF4",
				APPLE_API_ISSUER: "12345678-1234-1234-1234-1234567890ab",
			};
			const rawPemInPathPlan = buildMac.resolveBuildPlan({ mode: "dist" }, rawPemInPathEnv);
			await expect(buildMac.withPreparedBuildEnv(rawPemInPathPlan, rawPemInPathEnv, () => undefined, { tempBaseDir })).rejects.toThrow(
				/APPLE_API_KEY must be a path to a \.p8 file on disk/,
			);
			try {
				await buildMac.withPreparedBuildEnv(rawPemInPathPlan, rawPemInPathEnv, () => undefined, { tempBaseDir });
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				expect(msg).not.toContain(FAKE_PEM_BODY);
			}
		});
	});

	it("cleans up the materialized .p8 temp file and directory on SIGTERM", async () => {
		await withTempDirAsync("pika-mac-sigterm-", async (workDir) => {
			const fakeAppRoot = join(workDir, "app");
			const tempBaseDir = join(workDir, "tmp");
			const readyFile = join(workDir, "ready.json");
			mkdirSync(join(fakeAppRoot, "out", "main"), { recursive: true });
			mkdirSync(join(fakeAppRoot, "out", "renderer"), { recursive: true });
			mkdirSync(tempBaseDir, { recursive: true });
			writeFileSync(join(fakeAppRoot, "out", "main", "index.js"), "");
			writeFileSync(join(fakeAppRoot, "out", "renderer", "index.html"), "");

			const fakeBuilder = join(workDir, "fake-electron-builder.mjs");
			writeFileSync(
				fakeBuilder,
				[
					`#!${process.execPath}`,
					'import { writeFileSync } from "node:fs";',
					`writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({`,
					"  keyPath: process.env.APPLE_API_KEY ?? null,",
					"  hasContent: process.env.APPLE_API_KEY_CONTENT !== undefined,",
					"  hasBase64: process.env.APPLE_API_KEY_BASE64 !== undefined,",
					"}));",
					"setTimeout(() => {}, 30000);",
				].join("\n"),
				{ mode: 0o755 },
			);
			chmodSync(fakeBuilder, 0o755);

			const runnerScript = join(workDir, "run-main.mjs");
			writeFileSync(
				runnerScript,
				[
					`import { main } from ${JSON.stringify(pathToFileURL(buildMacScriptPath).href)};`,
					"try {",
					`  const code = await main(["--mode", "dist", "--no-op"], process.env, {`,
					`    appRoot: ${JSON.stringify(fakeAppRoot)},`,
					`    builderBin: ${JSON.stringify(fakeBuilder)},`,
					`    tempBaseDir: ${JSON.stringify(tempBaseDir)},`,
					'    platform: "darwin",',
					"  });",
					"  process.exitCode = code;",
					"} catch {",
					"  process.exitCode = 1;",
					"}",
				].join("\n"),
			);

			const child = spawn(process.execPath, [runnerScript], {
				cwd: workDir,
				env: {
					PATH: process.env.PATH,
					CI: "true",
					...FULL_API_KEY_CONTENT_ENV,
				},
				stdio: "ignore",
			});

			const deadline = Date.now() + 5000;
			while (!existsSync(readyFile) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(existsSync(readyFile)).toBe(true);

			const observed = JSON.parse(readFileSync(readyFile, "utf8")) as {
				keyPath: string | null;
				hasContent: boolean;
				hasBase64: boolean;
			};
			expect(observed.keyPath).toBeTruthy();
			expect(observed.hasContent).toBe(false);
			expect(observed.hasBase64).toBe(false);
			expect(existsSync(observed.keyPath!)).toBe(true);

			child.kill("SIGTERM");
			await new Promise<void>((resolveExit) => {
				child.once("close", () => resolveExit());
			});

			expect(existsSync(observed.keyPath!)).toBe(false);
			expect(readdirSync(tempBaseDir)).toEqual([]);
		});
	});
});

describe("1Password local re-exec decision and CI bypass", () => {
	it("evaluates shouldUseOnePassword across CI, flags, re-entrancy, and missing files", () => {
		const fakeRepoRoot = "/fake/repo";
		const fakeScript = "/fake/repo/scripts/with-secrets.sh";
		const fakeEnvOp = "/fake/repo/.env.op";
		const existing = new Set([fakeScript, fakeEnvOp]);
		const paths: OnePasswordPaths = {
			repoRoot: fakeRepoRoot,
			cwd: "/fake/repo/apps/desktop",
			exists: (p) => existing.has(p),
		};

		expect(buildMac.shouldUseOnePassword({}, {}, paths)).toBe(true);
		expect(buildMac.shouldUseOnePassword({ noOp: false, help: false }, {}, paths)).toBe(true);

		// Non-truthy flag values do not disable local 1Password
		expect(
			buildMac.shouldUseOnePassword({}, { CI: "false", GITHUB_ACTIONS: "0", PIKA_NO_OP: "0", PIKA_SECRETS_LOADED: "false" }, paths),
		).toBe(true);

		// CI strictly bypasses 1Password
		expect(buildMac.shouldUseOnePassword({}, { CI: "true" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { CI: "TRUE" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { CI: "1" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { GITHUB_ACTIONS: "true" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { GITHUB_ACTIONS: "1" }, paths)).toBe(false);

		// Explicit opt-out, re-entrancy guard, CLI --no-op, and --help
		expect(buildMac.shouldUseOnePassword({}, { PIKA_NO_OP: "1" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { PIKA_NO_OP: "true" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { PIKA_SECRETS_LOADED: "1" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, { PIKA_SECRETS_LOADED: "true" }, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({ noOp: true }, {}, paths)).toBe(false);
		expect(buildMac.shouldUseOnePassword({ help: true }, {}, paths)).toBe(false);

		// Missing .env.op or missing scripts/with-secrets.sh
		expect(buildMac.shouldUseOnePassword({}, {}, { ...paths, exists: (p) => p === fakeScript })).toBe(false);
		expect(buildMac.shouldUseOnePassword({}, {}, { ...paths, exists: (p) => p === fakeEnvOp })).toBe(false);

		// Custom PIKA_OP_ENV_FILE (absolute, relative to cwd, relative to repoRoot)
		const customAbs = "/custom/.env.op.local";
		const cwdRel = "/fake/repo/apps/desktop/local.env.op";
		const repoRel = "/fake/repo/.env.op.local";
		const customExisting = new Set([fakeScript, customAbs, cwdRel, repoRel]);
		const customPaths: OnePasswordPaths = {
			repoRoot: fakeRepoRoot,
			cwd: "/fake/repo/apps/desktop",
			exists: (p) => customExisting.has(p),
		};

		expect(buildMac.shouldUseOnePassword({}, { PIKA_OP_ENV_FILE: customAbs }, customPaths)).toBe(true);
		expect(buildMac.shouldUseOnePassword({}, { PIKA_OP_ENV_FILE: "local.env.op" }, customPaths)).toBe(true);
		expect(buildMac.shouldUseOnePassword({}, { PIKA_OP_ENV_FILE: ".env.op.local" }, customPaths)).toBe(true);
		expect(buildMac.shouldUseOnePassword({}, { PIKA_OP_ENV_FILE: "/does/not/exist" }, customPaths)).toBe(false);
	});

	it("builds with-secrets.sh --scope macos re-exec arguments cleanly", () => {
		expect(
			buildMac.buildOnePasswordReexecArgs({
				scriptPath: "/repo/apps/desktop/scripts/build-mac.mjs",
				argv: ["--mode", "dist", "--require-notarize"],
				nodePath: "/usr/local/bin/node",
			}),
		).toEqual([
			"--scope",
			"macos",
			"--",
			"/usr/local/bin/node",
			"/repo/apps/desktop/scripts/build-mac.mjs",
			"--no-op",
			"--mode",
			"dist",
			"--require-notarize",
		]);

		expect(
			buildMac.buildOnePasswordReexecArgs({
				scriptPath: "/repo/apps/desktop/scripts/build-mac.mjs",
				argv: ["--mode", "dist"],
				envFile: "/repo/.env.op.local",
				nodePath: "/usr/local/bin/node",
			}),
		).toEqual([
			"--scope",
			"macos",
			"--env-file",
			"/repo/.env.op.local",
			"--",
			"/usr/local/bin/node",
			"/repo/apps/desktop/scripts/build-mac.mjs",
			"--no-op",
			"--mode",
			"dist",
		]);
	});

	it("re-execs scripts/with-secrets.sh --scope macos locally when .env.op exists and never invokes it on CI or --no-op", async () => {
		await withTempDirAsync("pika-mac-op-reexec-", async (fakeRepo) => {
			const scriptsDir = join(fakeRepo, "scripts");
			mkdirSync(scriptsDir, { recursive: true });
			const envOpPath = join(fakeRepo, ".env.op");
			const sentinelPath = join(fakeRepo, "with-secrets-invoked.json");
			const tempBaseDir = join(fakeRepo, "tmp");
			mkdirSync(tempBaseDir, { recursive: true });
			writeFileSync(envOpPath, "APPLE_API_KEY_ID=op://Pika/Apple/key_id\n");

			const fakeWithSecrets = join(scriptsDir, "with-secrets.sh");
			writeFileSync(
				fakeWithSecrets,
				[
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					`${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' ${JSON.stringify(sentinelPath)} "$@"`,
					'while [ "$#" -gt 0 ]; do',
					'  if [ "$1" = "--" ]; then',
					"    shift",
					"    break",
					"  fi",
					"  shift",
					"done",
					"export PIKA_SECRETS_LOADED=1",
					`export APPLE_API_KEY_CONTENT='${FAKE_P8_PEM}'`,
					'export APPLE_API_KEY_ID="ABC123DEF4"',
					'export APPLE_API_ISSUER="12345678-1234-1234-1234-1234567890ab"',
					'exec "$@"',
				].join("\n"),
				{ mode: 0o755 },
			);
			chmodSync(fakeWithSecrets, 0o755);

			// 1. Local invocation re-execs with-secrets.sh --scope macos and succeeds in --dry-run with 0 temp files
			const localCode = await buildMac.main(
				["--mode", "dist", "--require-notarize", "--dry-run"],
				{ PATH: process.env.PATH, TMPDIR: tempBaseDir },
				{ repoRoot: fakeRepo, withSecretsScript: fakeWithSecrets, envFile: envOpPath },
			);
			expect(localCode).toBe(0);
			expect(existsSync(sentinelPath)).toBe(true);
			const recordedArgs = JSON.parse(readFileSync(sentinelPath, "utf8")) as string[];
			expect(recordedArgs.slice(0, 2)).toEqual(["--scope", "macos"]);
			expect(recordedArgs).toContain("--no-op");
			expect(readdirSync(tempBaseDir)).toEqual([]);

			// 2. CI=true, GITHUB_ACTIONS=true, PIKA_NO_OP=1, PIKA_SECRETS_LOADED=1, and --no-op never invoke with-secrets.sh
			rmSync(sentinelPath, { force: true });
			for (const [label, args, env] of [
				["CI=true", ["--mode", "dist", "--dry-run"], { PATH: process.env.PATH, CI: "true", ...FULL_API_KEY_CONTENT_ENV }],
				[
					"GITHUB_ACTIONS=true",
					["--mode", "dist", "--dry-run"],
					{ PATH: process.env.PATH, GITHUB_ACTIONS: "true", ...FULL_API_KEY_CONTENT_ENV },
				],
				["PIKA_NO_OP=1", ["--mode", "dist", "--dry-run"], { PATH: process.env.PATH, PIKA_NO_OP: "1", ...FULL_API_KEY_CONTENT_ENV }],
				[
					"PIKA_SECRETS_LOADED=1",
					["--mode", "dist", "--dry-run"],
					{ PATH: process.env.PATH, PIKA_SECRETS_LOADED: "1", ...FULL_API_KEY_CONTENT_ENV },
				],
				["--no-op", ["--mode", "dist", "--no-op", "--dry-run"], { PATH: process.env.PATH, ...FULL_API_KEY_CONTENT_ENV }],
			] as const) {
				const code = await buildMac.main([...args], env, {
					repoRoot: fakeRepo,
					withSecretsScript: fakeWithSecrets,
					envFile: envOpPath,
				});
				expect(code, label).toBe(0);
				expect(existsSync(sentinelPath), `${label} must not invoke with-secrets.sh`).toBe(false);
			}
		});
	});
});

describe("build-mac CLI parsing, build plan resolution, and electron-builder args", () => {
	it("parses CLI flags including pnpm `--` separator, --no-op, mode aliases, and arch flags", () => {
		expect(buildMac.parseCliArgs(["--mode", "dir"])).toEqual({
			mode: "dir",
			requireNotarize: false,
			noNotarize: false,
			fast: false,
			noOp: false,
			dryRun: false,
			arch: null,
			install: false,
			noLaunch: false,
			noRestartNode: false,
			dest: null,
			help: false,
		});
		expect(buildMac.parseCliArgs(["--mode=dist", "--", "--require-notarize", "--no-op", "--arm64", "--dry-run"])).toEqual({
			mode: "dist",
			requireNotarize: true,
			noNotarize: false,
			fast: false,
			noOp: true,
			dryRun: true,
			arch: "arm64",
			install: false,
			noLaunch: false,
			noRestartNode: false,
			dest: null,
			help: false,
		});
		expect(buildMac.parseCliArgs(["--dir", "--no-notarize", "--universal", "--install", "--no-launch", "--dest=/tmp/Apps"])).toEqual({
			mode: "dir",
			requireNotarize: false,
			noNotarize: true,
			fast: false,
			noOp: false,
			dryRun: false,
			arch: "universal",
			install: true,
			noLaunch: true,
			noRestartNode: false,
			dest: "/tmp/Apps",
			help: false,
		});

		expect(buildMac.formatUsage()).toContain("--no-op");
		expect(buildMac.formatUsage()).toContain("--install");

		expect(() => buildMac.parseCliArgs(["--require-notarize", "--no-notarize"])).toThrow(
			/Cannot combine --require-notarize and --no-notarize/,
		);
		expect(() => buildMac.parseCliArgs(["--arm64", "--x64"])).toThrow(/Conflicting architecture flags/);
		expect(() => buildMac.parseCliArgs(["--mode", "invalid"])).toThrow(/Invalid or missing value for --mode/);
		expect(() => buildMac.parseCliArgs(["--bogus"])).toThrow(/Unknown argument: --bogus/);
	});

	it("constructs electron-builder CLI args for pack:mac:signed vs dist:mac", () => {
		expect(buildMac.buildElectronBuilderArgs({ mode: "dir", notarize: false })).toEqual([
			"--mac",
			"--dir",
			"--publish",
			"never",
			"-c",
			"electron-builder.mac.yml",
			"-c.mac.notarize=false",
		]);
		expect(buildMac.buildElectronBuilderArgs({ mode: "dist", notarize: true })).toEqual([
			"--mac",
			"--publish",
			"never",
			"-c",
			"electron-builder.mac.yml",
			"-c.mac.notarize=true",
		]);
		expect(buildMac.buildElectronBuilderArgs({ mode: "dist", notarize: false, arch: "arm64" })).toEqual([
			"--mac",
			"--publish",
			"never",
			"-c",
			"electron-builder.mac.yml",
			"-c.mac.notarize=false",
			"--arm64",
		]);
	});

	it("skips notarization by default for pack:mac:signed (dir) even if creds exist, unless --require-notarize is passed", () => {
		const defaultDirPlan = buildMac.resolveBuildPlan({ mode: "dir" }, FULL_API_KEY_ENV);
		expect(defaultDirPlan.notarize).toBe(false);
		expect(defaultDirPlan.notarizeMode).toBe("skipped-dir");
		expect(defaultDirPlan.apiKeySource).toBeNull();
		expect(defaultDirPlan.args).toContain("--dir");
		expect(defaultDirPlan.args).toContain("-c.mac.notarize=false");

		const forcedDirPlan = buildMac.resolveBuildPlan({ mode: "dir", requireNotarize: true }, FULL_API_KEY_ENV);
		expect(forcedDirPlan.notarize).toBe(true);
		expect(forcedDirPlan.notarizeMode).toBe("api-key");
		expect(forcedDirPlan.apiKeySource).toBe("APPLE_API_KEY");
		expect(forcedDirPlan.args).toContain("--dir");
		expect(forcedDirPlan.args).toContain("-c.mac.notarize=true");
	});

	it("auto-enables notarization for dist:mac when creds exist and cleanly skips when none exist", () => {
		const noCredsPlan = buildMac.resolveBuildPlan({ mode: "dist" }, {});
		expect(noCredsPlan.notarize).toBe(false);
		expect(noCredsPlan.notarizeMode).toBe("none");
		expect(noCredsPlan.reason).toContain("no notarization credentials set");
		expect(noCredsPlan.args).not.toContain("--dir");
		expect(noCredsPlan.args).toContain("-c.mac.notarize=false");

		const apiKeyPlan = buildMac.resolveBuildPlan({ mode: "dist" }, FULL_API_KEY_ENV);
		expect(apiKeyPlan.notarize).toBe(true);
		expect(apiKeyPlan.notarizeMode).toBe("api-key");
		expect(apiKeyPlan.apiKeySource).toBe("APPLE_API_KEY");
		expect(apiKeyPlan.args).toContain("-c.mac.notarize=true");

		const inlineContentPlan = buildMac.resolveBuildPlan({ mode: "dist" }, FULL_API_KEY_CONTENT_ENV);
		expect(inlineContentPlan.notarize).toBe(true);
		expect(inlineContentPlan.notarizeMode).toBe("api-key");
		expect(inlineContentPlan.apiKeySource).toBe("APPLE_API_KEY_CONTENT");
		expect(inlineContentPlan.args).toContain("-c.mac.notarize=true");

		const base64Plan = buildMac.resolveBuildPlan({ mode: "dist" }, FULL_API_KEY_BASE64_ENV);
		expect(base64Plan.notarize).toBe(true);
		expect(base64Plan.notarizeMode).toBe("api-key");
		expect(base64Plan.apiKeySource).toBe("APPLE_API_KEY_BASE64");
		expect(base64Plan.args).toContain("-c.mac.notarize=true");

		const appleIdPlan = buildMac.resolveBuildPlan({ mode: "dist" }, FULL_APPLE_ID_ENV);
		expect(appleIdPlan.notarize).toBe(true);
		expect(appleIdPlan.notarizeMode).toBe("apple-id");
		expect(appleIdPlan.args).toContain("-c.mac.notarize=true");
	});

	it("enforces --require-notarize and respects --no-notarize override", () => {
		expect(() => buildMac.resolveBuildPlan({ mode: "dist", requireNotarize: true }, {})).toThrow(
			/Notarization is required \(--require-notarize\)/,
		);
		expect(() => buildMac.resolveBuildPlan({ mode: "dist", requireNotarize: true }, { APPLE_API_KEY: "/tmp/key.p8" })).toThrow(
			/Incomplete App Store Connect API key/,
		);

		const disabledWithFullCreds = buildMac.resolveBuildPlan({ mode: "dist", noNotarize: true }, FULL_API_KEY_ENV);
		expect(disabledWithFullCreds.notarize).toBe(false);
		expect(disabledWithFullCreds.notarizeMode).toBe("disabled");
		expect(disabledWithFullCreds.args).toContain("-c.mac.notarize=false");

		const disabledWithPartialCreds = buildMac.resolveBuildPlan({ mode: "dist", noNotarize: true }, { APPLE_TEAM_ID: "TEAM123456" });
		expect(disabledWithPartialCreds.notarize).toBe(false);
		expect(disabledWithPartialCreds.notarizeMode).toBe("disabled");
	});

	it("supports --dry-run end-to-end without leaking secret values or creating temp .p8 files", () => {
		withTempDir("pika-mac-dry-run-tmp-", (isolatedTmpDir) => {
			const secretPassword = "super-secret-app-password-value";
			const okRun = spawnSync(process.execPath, [buildMacScriptPath, "--mode", "dist", "--dry-run"], {
				cwd: desktopRoot,
				env: {
					PATH: process.env.PATH,
					TMPDIR: isolatedTmpDir,
					CI: "true",
					APPLE_ID: "release@example.com",
					APPLE_APP_SPECIFIC_PASSWORD: secretPassword,
					APPLE_TEAM_ID: "TEAM123456",
				},
				encoding: "utf8",
			});
			expect(okRun.status).toBe(0);
			expect(okRun.stdout).toContain("notarization=enabled");
			expect(okRun.stdout).toContain("-c.mac.notarize=true");
			expect(okRun.stdout).not.toContain(secretPassword);
			expect(okRun.stderr).not.toContain(secretPassword);

			const contentDryRun = spawnSync(process.execPath, [buildMacScriptPath, "--mode", "dist", "--require-notarize", "--dry-run"], {
				cwd: desktopRoot,
				env: {
					PATH: process.env.PATH,
					TMPDIR: isolatedTmpDir,
					CI: "true",
					...FULL_API_KEY_CONTENT_ENV,
				},
				encoding: "utf8",
			});
			expect(contentDryRun.status).toBe(0);
			expect(contentDryRun.stdout).toContain("notarization=enabled");
			expect(contentDryRun.stdout).toContain("APPLE_API_KEY_CONTENT");
			expect(contentDryRun.stdout).not.toContain(FAKE_PEM_BODY);
			expect(contentDryRun.stderr).not.toContain(FAKE_PEM_BODY);

			const base64DryRun = spawnSync(process.execPath, [buildMacScriptPath, "--mode", "dist", "--require-notarize", "--dry-run"], {
				cwd: desktopRoot,
				env: {
					PATH: process.env.PATH,
					TMPDIR: isolatedTmpDir,
					PIKA_NO_OP: "1",
					...FULL_API_KEY_BASE64_ENV,
				},
				encoding: "utf8",
			});
			expect(base64DryRun.status).toBe(0);
			expect(base64DryRun.stdout).toContain("notarization=enabled");
			expect(base64DryRun.stdout).toContain("APPLE_API_KEY_BASE64");
			expect(base64DryRun.stdout).not.toContain(FAKE_P8_BASE64);
			expect(base64DryRun.stderr).not.toContain(FAKE_P8_BASE64);

			// Zero temp .p8 files or directories written during --dry-run
			expect(readdirSync(isolatedTmpDir)).toEqual([]);

			const missingReqRun = spawnSync(process.execPath, [buildMacScriptPath, "--mode", "dist", "--require-notarize", "--dry-run"], {
				cwd: desktopRoot,
				env: { PATH: process.env.PATH, PIKA_NO_OP: "1" },
				encoding: "utf8",
			});
			expect(missingReqRun.status).toBe(1);
			expect(missingReqRun.stderr).toContain("Notarization is required (--require-notarize)");
		});
	});
});

describe("entitlements.mac.plist and electron-builder configs", () => {
	it("keeps build/entitlements.mac.plist minimal and valid XML plist", () => {
		const plistPath = resolve(desktopRoot, "build", "entitlements.mac.plist");
		const content = readFileSync(plistPath, "utf8");

		expect(content).toContain("<!DOCTYPE plist");
		expect(content).toMatch(/<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
		expect(content).toMatch(/<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<true\/>/);
		expect(content).not.toContain("com.apple.security.cs.disable-library-validation");

		if (process.platform === "darwin") {
			const lint = spawnSync("plutil", ["-lint", plistPath], { encoding: "utf8" });
			expect(lint.status, lint.stderr || lint.stdout).toBe(0);
		}
	});

	it("keeps apps/desktop/electron-builder.yml strictly unsigned for local dev and E2E", () => {
		const raw = readFileSync(resolve(desktopRoot, "electron-builder.yml"), "utf8");
		const config = parseSimpleBuilderYaml(raw);
		const mac = config.mac as Record<string, YamlScalar | YamlScalar[]>;

		expect(config.afterPack).toBe("scripts/after-pack.mjs");
		expect(config.npmRebuild).toBe(false);
		expect(mac.identity).toBeNull();
		expect(mac.hardenedRuntime).toBe(false);
		expect(mac.target).toEqual(["dir"]);
	});

	it("configures electron-builder.mac.yml for Hardened Runtime Developer ID signing", () => {
		const raw = readFileSync(resolve(desktopRoot, "electron-builder.mac.yml"), "utf8");
		const config = parseSimpleBuilderYaml(raw);
		const mac = config.mac as Record<string, YamlScalar | YamlScalar[]>;
		const dmg = config.dmg as Record<string, YamlScalar | YamlScalar[]>;

		expect(config.appId).toBe("dev.pika.desktop");
		expect(config.productName).toBe("pika");
		expect(config.afterPack).toBe("scripts/after-pack.mjs");
		expect(config.forceCodeSigning).toBe(true);
		expect(config.npmRebuild).toBe(false);

		expect(mac.identity).toBeUndefined();
		expect(mac.hardenedRuntime).toBe(true);
		expect(mac.gatekeeperAssess).toBe(false);
		expect(mac.strictVerify).toBe(true);
		expect(mac.entitlements).toBe("build/entitlements.mac.plist");
		expect(mac.entitlementsInherit).toBe("build/entitlements.mac.plist");
		expect(mac.notarize).toBe(false);
		expect(mac.target).toEqual(["dmg", "zip"]);

		expect(dmg.sign).toBe(false);
	});

	it("wires pack:local (unsigned), pack:mac:signed, and dist:mac scripts in apps/desktop/package.json", () => {
		const pkg = JSON.parse(readFileSync(resolve(desktopRoot, "package.json"), "utf8")) as {
			scripts: Record<string, string>;
		};

		expect(pkg.scripts["pack:local"]).toBe("pnpm run build && electron-builder --dir -c electron-builder.yml");
		expect(pkg.scripts["pack:mac:signed"]).toBe("pnpm run build && node scripts/build-mac.mjs --mode dir");
		expect(pkg.scripts["dist:mac"]).toBe("pnpm run build && node scripts/build-mac.mjs --mode dist");
		expect(pkg.scripts["install:mac"]).toBe("node scripts/install-mac.mjs");
		expect(pkg.scripts["build:install:mac"]).toBe("pnpm run build && node scripts/build-mac.mjs --mode dir --no-op --install");
	});

	it("stages PikaRtcHelper.app (dev.pika.rtc-helper) in build-mac.mjs and declares extraResources in electron-builder.mac.yml", () => {
		const rawMacYml = readFileSync(resolve(desktopRoot, "electron-builder.mac.yml"), "utf8");
		expect(rawMacYml).toContain("extraResources:");
		expect(rawMacYml).toContain("PikaRtcHelper.app/**/*");

		withTempDir("pika-mac-stage-rtc-", (dir) => {
			const fakeAppRoot = join(dir, "apps", "desktop");
			const fakeBin = join(dir, "pika-rtc-helper");
			mkdirSync(fakeAppRoot, { recursive: true });
			writeFileSync(fakeBin, "#!/bin/sh\necho helper\n", { mode: 0o755 });
			chmodSync(fakeBin, 0o755);

			const staged = buildMac.stageRtcHelperApp({
				appRoot: fakeAppRoot,
				repoRoot: dir,
				env: { PIKA_RTC_HELPER_BIN: fakeBin },
			});
			try {
				expect(staged.staged).toBe(true);
				expect(staged.bundleId).toBe("dev.pika.rtc-helper");
				expect(existsSync(join(staged.appPath, "Contents", "MacOS", "pika-rtc-helper"))).toBe(true);
				const plist = readFileSync(join(staged.appPath, "Contents", "Info.plist"), "utf8");
				expect(plist).toContain("<string>dev.pika.rtc-helper</string>");
			} finally {
				staged.cleanup();
			}
			expect(existsSync(staged.appPath)).toBe(false);
		});
	});

	it("copies bundled pika-node in after-pack.mjs, configures signIgnore in electron-builder.mac.yml, and prunes non-target-arch native binaries", () => {
		const rawMacYml = readFileSync(resolve(desktopRoot, "electron-builder.mac.yml"), "utf8");
		const rawAfterPack = readFileSync(resolve(desktopRoot, "scripts", "after-pack.mjs"), "utf8");
		expect(rawAfterPack).toContain("pika-node");
		expect(rawMacYml).toContain("signIgnore:");
		expect(rawMacYml).toContain("quickjs-wasi/extensions");

		withTempDir("pika-mac-prune-node-", (dir) => {
			const nm = join(dir, "node_modules");
			mkdirSync(join(nm, ".bin"), { recursive: true });
			writeFileSync(join(nm, ".bin", "dummy"), "x");
			mkdirSync(join(nm, "node-pty", "third_party", "conpty", "win10-arm64"), { recursive: true });
			writeFileSync(join(nm, "node-pty", "third_party", "conpty", "win10-arm64", "OpenConsole.exe"), "pe");
			mkdirSync(join(nm, "node-pty", "prebuilds", "darwin-arm64"), { recursive: true });
			mkdirSync(join(nm, "node-pty", "prebuilds", "darwin-x64"), { recursive: true });
			mkdirSync(join(nm, "node-pty", "prebuilds", "win32-arm64"), { recursive: true });
			writeFileSync(join(nm, "node-pty", "prebuilds", "darwin-arm64", "pty.node"), "arm64");
			writeFileSync(join(nm, "node-pty", "prebuilds", "darwin-arm64", "spawn-helper"), "helper", { mode: 0o644 });
			writeFileSync(join(nm, "node-pty", "prebuilds", "darwin-x64", "pty.node"), "x64");
			writeFileSync(join(nm, "node-pty", "prebuilds", "win32-arm64", "pty.node"), "win");

			mkdirSync(join(nm, "agent-desktop", "bin"), { recursive: true });
			writeFileSync(join(nm, "agent-desktop", "bin", "agent-desktop-darwin-arm64"), "arm64");
			writeFileSync(join(nm, "agent-desktop", "bin", "agent-desktop-darwin-x64"), "x64");
			writeFileSync(join(nm, "agent-desktop", "bin", "agent-desktop-linux-arm64"), "linux");
			writeFileSync(join(nm, "agent-desktop", "bin", "agent-desktop-win32-x64.exe"), "win");

			mkdirSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-arm64"), { recursive: true });
			mkdirSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-x64"), { recursive: true });
			mkdirSync(join(nm, "@earendil-works", "pi-tui", "native", "linux", "prebuilds", "linux-x64"), { recursive: true });
			writeFileSync(
				join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-arm64", "darwin-platform.node"),
				"arm64",
			);
			writeFileSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-x64", "darwin-platform.node"), "x64");
			writeFileSync(join(nm, "@earendil-works", "pi-tui", "native", "linux", "prebuilds", "linux-x64", "linux-platform-x11.node"), "linux");

			mkdirSync(join(dir, "packages", "pika-node", "tests"), { recursive: true });
			writeFileSync(join(dir, "packages", "pika-node", "tests", "foo.test.ts"), "test");
			writeFileSync(join(nm, "foo.js.map"), "map");

			buildMac.pruneStagedPikaNode(dir, "arm64");

			expect(existsSync(join(nm, ".bin"))).toBe(false);
			expect(existsSync(join(nm, "node-pty", "third_party", "conpty"))).toBe(false);
			expect(existsSync(join(nm, "node-pty", "prebuilds", "darwin-arm64", "pty.node"))).toBe(true);
			expect(existsSync(join(nm, "node-pty", "prebuilds", "darwin-x64"))).toBe(false);
			expect(existsSync(join(nm, "node-pty", "prebuilds", "win32-arm64"))).toBe(false);
			if (process.platform !== "win32") {
				expect(statSync(join(nm, "node-pty", "prebuilds", "darwin-arm64", "spawn-helper")).mode & 0o111).toBe(0o111);
			}
			expect(existsSync(join(nm, "agent-desktop", "bin", "agent-desktop-darwin-arm64"))).toBe(true);
			expect(existsSync(join(nm, "agent-desktop", "bin", "agent-desktop-darwin-x64"))).toBe(false);
			expect(existsSync(join(nm, "agent-desktop", "bin", "agent-desktop-linux-arm64"))).toBe(false);
			expect(existsSync(join(nm, "agent-desktop", "bin", "agent-desktop-win32-x64.exe"))).toBe(false);
			expect(
				existsSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-arm64", "darwin-platform.node")),
			).toBe(true);
			expect(existsSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-x64"))).toBe(false);
			expect(existsSync(join(nm, "@earendil-works", "pi-tui", "native", "linux"))).toBe(false);
			expect(existsSync(join(dir, "packages", "pika-node", "tests"))).toBe(false);
			expect(existsSync(join(nm, "foo.js.map"))).toBe(false);
		});
	});

	it("dynamically mirrors every workspace package export into symlink-free .mjs shims", () => {
		const repoRoot = resolve(desktopRoot, "../..");
		withTempDir("pika-mac-shims-", (dir) => {
			// Mirror real workspace `@pika/agent-modules` exports (including `./runtime-registry`).
			const agentShimDir = join(dir, "node_modules", "@pika", "agent-modules");
			const agentExports = buildMac.writeWorkspacePackageShim({
				pkgName: "@pika/agent-modules",
				stagedPkgDir: resolve(repoRoot, "packages", "agent-modules"),
				shimDir: agentShimDir,
				relativePackagesDir: "agent-modules",
			});
			expect(agentExports).toMatchObject({
				"./manifest": "./manifest.mjs",
				"./runtime-registry": "./runtime-registry.mjs",
			});
			expect(readFileSync(join(agentShimDir, "manifest.mjs"), "utf8")).toBe(
				'export * from "../../../packages/agent-modules/manifest.ts";\n',
			);
			expect(readFileSync(join(agentShimDir, "runtime-registry.mjs"), "utf8")).toBe(
				'export * from "../../../packages/agent-modules/runtime-registry.ts";\n',
			);
			const agentPkg = JSON.parse(readFileSync(join(agentShimDir, "package.json"), "utf8")) as {
				name: string;
				type: string;
				exports: Record<string, string>;
			};
			expect(agentPkg.name).toBe("@pika/agent-modules");
			expect(agentPkg.type).toBe("module");
			expect(agentPkg.exports["./runtime-registry"]).toBe("./runtime-registry.mjs");

			// Mirror real workspace `@pika/protocol` exports (`.`, `./protocol`, `./crypto`).
			const protocolShimDir = join(dir, "node_modules", "@pika", "protocol");
			const protocolExports = buildMac.writeWorkspacePackageShim({
				pkgName: "@pika/protocol",
				stagedPkgDir: resolve(repoRoot, "packages", "protocol"),
				shimDir: protocolShimDir,
				relativePackagesDir: "protocol",
			});
			expect(protocolExports).toEqual({
				".": "./index.mjs",
				"./protocol": "./protocol.mjs",
				"./crypto": "./crypto.mjs",
			});
			expect(readFileSync(join(protocolShimDir, "index.mjs"), "utf8")).toBe('export * from "../../../packages/protocol/src/index.ts";\n');

			// Verify nested subpaths and conditional object exports compute the exact relative depth.
			const customPkgDir = join(dir, "packages", "custom");
			mkdirSync(customPkgDir, { recursive: true });
			writeFileSync(
				join(customPkgDir, "package.json"),
				JSON.stringify({
					name: "@pika/custom",
					version: "1.2.3",
					exports: {
						"./nested/helper": { import: "./src/nested/helper.ts" },
					},
				}),
			);
			const customShimDir = join(dir, "node_modules", "@pika", "custom");
			const customExports = buildMac.writeWorkspacePackageShim({
				pkgName: "@pika/custom",
				stagedPkgDir: customPkgDir,
				shimDir: customShimDir,
				relativePackagesDir: "custom",
			});
			expect(customExports).toEqual({ "./nested/helper": "./nested/helper.mjs" });
			expect(readFileSync(join(customShimDir, "nested", "helper.mjs"), "utf8")).toBe(
				'export * from "../../../../packages/custom/src/nested/helper.ts";\n',
			);
		});
	});
});

describe("macOS local installer (scripts/install-mac.mjs)", () => {
	it("parses install CLI flags and rejects invalid options", () => {
		expect(installMac.parseInstallArgs([])).toEqual({
			source: null,
			dest: null,
			arch: null,
			launch: true,
			verify: true,
			restartNode: true,
			forceRestartNode: false,
			dryRun: false,
			help: false,
		});

		expect(
			installMac.parseInstallArgs([
				"--",
				"--source",
				"./dist/mac-arm64/pika.app",
				"--dest=~/Applications",
				"--arm64",
				"--no-launch",
				"--no-verify",
				"--no-restart-node",
				"--force-restart-node",
				"--dry-run",
			]),
		).toEqual({
			source: "./dist/mac-arm64/pika.app",
			dest: "~/Applications",
			arch: "arm64",
			launch: false,
			verify: false,
			restartNode: false,
			forceRestartNode: true,
			dryRun: true,
			help: false,
		});

		expect(installMac.formatInstallUsage()).toContain("--no-launch");
		expect(() => installMac.parseInstallArgs(["--arm64", "--x64"])).toThrow(/Conflicting architecture flags/);
		expect(() => installMac.parseInstallArgs(["--source"])).toThrow(/Missing value for --source/);
		expect(() => installMac.parseInstallArgs(["--unknown"])).toThrow(/Unknown argument: --unknown/);
	});

	it("resolves dist/mac-* source candidates and expands destination paths safely", () => {
		const fakeAppRoot = "/repo/apps/desktop";
		expect(installMac.getDistAppCandidates({ appRoot: fakeAppRoot, hostArch: "arm64" })[0]).toBe(
			"/repo/apps/desktop/dist/mac-arm64/pika.app",
		);
		expect(installMac.getDistAppCandidates({ appRoot: fakeAppRoot, arch: "universal" })).toEqual([
			"/repo/apps/desktop/dist/mac-universal/pika.app",
		]);

		const found = installMac.resolveSourceAppPath({
			appRoot: fakeAppRoot,
			hostArch: "arm64",
			exists: (p) => p === "/repo/apps/desktop/dist/mac-universal/pika.app",
		});
		expect(found).toBe("/repo/apps/desktop/dist/mac-universal/pika.app");

		expect(installMac.resolveDestAppPath({ dest: null })).toBe("/Applications/pika.app");
		expect(installMac.resolveDestAppPath({ dest: "~/Applications", homeDir: "/Users/alice" })).toBe("/Users/alice/Applications/pika.app");
		expect(installMac.resolveDestAppPath({ dest: "~/Applications/Custom.app", homeDir: "/Users/alice" })).toBe(
			"/Users/alice/Applications/Custom.app",
		);
	});

	it("matches only pika.app Electron processes and ignores background pika-node launchd daemons", () => {
		const ps = [
			"  101 /Applications/pika.app/Contents/MacOS/pika",
			"  102 /Applications/pika.app/Contents/Frameworks/pika Helper (Renderer).app/Contents/MacOS/pika Helper (Renderer) --type=renderer",
			"  103 /Applications/pika.app/Contents/Frameworks/pika Helper (GPU).app/Contents/MacOS/pika Helper (GPU) --type=gpu-process",
			"  104 /opt/homebrew/bin/node /Applications/pika.app/Contents/Resources/pika-node/packages/pika-node/src/cli.ts daemon",
			"  105 /repo/apps/desktop/dist/mac-arm64/pika.app/Contents/MacOS/pika",
		].join("\n");

		expect(installMac.findAppProcesses(ps, "/Applications/pika.app")).toEqual({
			mainPids: [101],
			allPids: [101, 102, 103],
		});
	});

	it("atomically swaps an existing bundle and rolls back cleanly if rename fails", () => {
		withTempDir("pika-install-swap-", (dir) => {
			const source = join(dir, "src", "pika.app");
			const destDir = join(dir, "Applications");
			const dest = join(destDir, "pika.app");

			mkdirSync(join(source, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(source, "Contents", "version.txt"), "new-version");

			mkdirSync(join(dest, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(dest, "Contents", "version.txt"), "old-version");

			const fakeDitto = (file: string, args: string[]) => {
				if (file === "ditto") {
					const [from, to] = args;
					mkdirSync(join(to!, "Contents", "MacOS"), { recursive: true });
					writeFileSync(join(to!, "Contents", "version.txt"), readFileSync(join(from!, "Contents", "version.txt"), "utf8"));
				}
				return "";
			};

			const result = installMac.atomicSwapAppBundle(source, dest, {
				execFn: fakeDitto,
				now: () => 1000,
				pid: 42,
			});
			expect(result.replacedExisting).toBe(true);
			expect(readFileSync(join(dest, "Contents", "version.txt"), "utf8")).toBe("new-version");
			expect(existsSync(result.backupPath)).toBe(false);
			expect(existsSync(result.stagingPath)).toBe(false);

			// Now simulate a swap failure after moving dest -> backup and verify automatic rollback.
			writeFileSync(join(source, "Contents", "version.txt"), "broken-version");
			let renameCalls = 0;
			expect(() =>
				installMac.atomicSwapAppBundle(source, dest, {
					execFn: fakeDitto,
					rename: (oldPath, newPath) => {
						renameCalls += 1;
						if (renameCalls === 2) {
							throw new Error("EXDEV simulated swap failure");
						}
						// Use real fs rename for backup + rollback steps.
						renameSync(oldPath, newPath);
					},
					now: () => 2000,
					pid: 42,
				}),
			).toThrow(/EXDEV simulated swap failure/);

			expect(readFileSync(join(dest, "Contents", "version.txt"), "utf8")).toBe("new-version");
		});
	});

	it("restarts com.pika.node LaunchAgent only when plist exists and service is loaded", async () => {
		const calls: Array<[string, string[]]> = [];
		const okExec = (file: string, args: string[]) => {
			calls.push([file, args]);
			return "";
		};

		expect(
			await installMac.restartLocalNodeLaunchAgent({
				homeDir: "/Users/alice",
				uid: 501,
				exists: () => false,
				execFn: okExec,
				log: () => {},
			}),
		).toEqual({ restarted: false, reason: "not-installed" });

		expect(
			await installMac.restartLocalNodeLaunchAgent({
				homeDir: "/Users/alice",
				uid: 501,
				exists: () => true,
				execFn: (_file, args) => {
					if (args[0] === "print") throw new Error("Could not find service");
					return "";
				},
				log: () => {},
			}),
		).toEqual({ restarted: false, reason: "not-loaded" });

		expect(
			await installMac.restartLocalNodeLaunchAgent({
				homeDir: "/Users/alice",
				uid: 501,
				exists: () => true,
				execFn: okExec,
				probeSocket: async () => ({ reachable: false }),
				log: () => {},
			}),
		).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
		expect(calls).toEqual([
			["launchctl", ["print", "gui/501/com.pika.node"]],
			["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
		]);
	});

	it("defers com.pika.node LaunchAgent restart when active runs exist or live older node omits activeRuns unless forceRestartNode is true", async () => {
		await withTempDirAsync("pika-install-active-runs-", async (dir) => {
			const homeDir = join(dir, "home");
			const nodeHome = join(homeDir, ".pika-node");
			const plistPath = join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist");
			const statePath = join(nodeHome, "run", "state.json");
			mkdirSync(dirname(plistPath), { recursive: true });
			mkdirSync(dirname(statePath), { recursive: true });
			writeFileSync(plistPath, "<plist></plist>");
			writeFileSync(statePath, JSON.stringify({ version: "0.1.0", buildNumber: 1, pid: 42424, activeRuns: 2 }));

			const calls: Array<[string, string[]]> = [];
			const deferred = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				nodeHome,
				uid: 501,
				isPidAlive: (pid) => pid === 42424,
				probeSocket: async () => ({ reachable: false }),
				execFn: (file, args) => {
					calls.push([file, args]);
					return "";
				},
				log: () => {},
			});
			expect(deferred).toEqual({
				restarted: false,
				reason: "active-runs",
				activeRuns: 2,
				deferred: true,
				serviceTarget: "gui/501/com.pika.node",
			});
			expect(calls).toEqual([["launchctl", ["print", "gui/501/com.pika.node"]]]);

			// Legacy daemon state.json WITHOUT `activeRuns` while PID is alive MUST fail closed (`active-runs-unknown`).
			calls.length = 0;
			writeFileSync(statePath, JSON.stringify({ version: "0.0.9", pid: 42424 }));
			const legacyDeferred = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				nodeHome,
				uid: 501,
				isPidAlive: (pid) => pid === 42424,
				probeSocket: async () => ({ reachable: false }),
				execFn: (file, args) => {
					calls.push([file, args]);
					return "";
				},
				log: () => {},
			});
			expect(legacyDeferred).toEqual({
				restarted: false,
				reason: "active-runs-unknown",
				deferred: true,
				serviceTarget: "gui/501/com.pika.node",
			});
			expect(calls).toEqual([["launchctl", ["print", "gui/501/com.pika.node"]]]);

			// Live socket confirmation of 0 active runs allows restart even when state.json is legacy.
			calls.length = 0;
			const socketConfirmedIdle = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				nodeHome,
				uid: 501,
				isPidAlive: (pid) => pid === 42424,
				probeSocket: async () => ({ reachable: true, activeRuns: 0 }),
				execFn: (file, args) => {
					calls.push([file, args]);
					return "";
				},
				log: () => {},
			});
			expect(socketConfirmedIdle).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(calls).toEqual([
				["launchctl", ["print", "gui/501/com.pika.node"]],
				["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
			]);

			// Explicit forceRestartNode overrides active-run deferral.
			calls.length = 0;
			const forced = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				nodeHome,
				uid: 501,
				forceRestartNode: true,
				isPidAlive: (pid) => pid === 42424,
				probeSocket: async () => ({ reachable: true, activeRuns: 2 }),
				execFn: (file, args) => {
					calls.push([file, args]);
					return "";
				},
				log: () => {},
			});
			expect(forced).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(calls).toEqual([
				["launchctl", ["print", "gui/501/com.pika.node"]],
				["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
			]);
		});
	});

	it("rewrites stale bundled .app cli.ts paths in com.pika.node.plist and reloads launchd", async () => {
		await withTempDirAsync("pika-install-plist-reconcile-", async (dir) => {
			const homeDir = join(dir, "home");
			const destPath = join(dir, "Applications", "pika.app");
			const plistPath = join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist");
			const expectedCli = join(destPath, "Contents", "Resources", "pika-node", "packages", "pika-node", "src", "cli.ts");
			const staleCli =
				"/Users/dev/Code/pika/apps/desktop/dist/mac-arm64/pika.app/Contents/Resources/pika-node/packages/pika-node/src/cli.ts";

			mkdirSync(dirname(plistPath), { recursive: true });
			mkdirSync(dirname(expectedCli), { recursive: true });
			writeFileSync(expectedCli, "// cli\n");
			writeFileSync(
				plistPath,
				[
					'<?xml version="1.0" encoding="UTF-8"?>',
					'<plist version="1.0"><dict>',
					"  <key>ProgramArguments</key><array>",
					"    <string>/opt/homebrew/bin/node</string>",
					`    <string>${staleCli}</string>`,
					"    <string>run</string>",
					"  </array>",
					"</dict></plist>",
				].join("\n"),
			);

			const calls: Array<[string, string[]]> = [];

			// First: if launchctl print reports a live PID without confirmed idle status, MUST NOT rewrite plist or bootout!
			const deferredRes = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				uid: 501,
				destPath,
				isPidAlive: (pid) => pid === 88999,
				probeSocket: async () => ({ reachable: false }),
				execFn: (file, args) => {
					calls.push([file, args]);
					if (args[0] === "print") return "state = running\n\tpid = 88999\n";
					return "";
				},
				log: () => {},
			});
			expect(deferredRes).toEqual({
				restarted: false,
				reason: "active-runs-unknown",
				deferred: true,
				serviceTarget: "gui/501/com.pika.node",
				plistUpdateDeferred: true,
			});
			expect(readFileSync(plistPath, "utf8")).toContain(staleCli);
			expect(calls).toEqual([["launchctl", ["print", "gui/501/com.pika.node"]]]);

			// Once idle / not running, rewrites plist and reloads launchd.
			calls.length = 0;
			const res = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				uid: 501,
				destPath,
				probeSocket: async () => ({ reachable: false }),
				execFn: (file, args) => {
					calls.push([file, args]);
					return "";
				},
				log: () => {},
			});

			expect(res).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node", reloaded: true });
			const updatedPlist = readFileSync(plistPath, "utf8");
			expect(updatedPlist).toContain(`<string>${expectedCli}</string>`);
			expect(updatedPlist).not.toContain(staleCli);
			expect(calls).toEqual([
				["launchctl", ["print", "gui/501/com.pika.node"]],
				["launchctl", ["bootout", "gui/501/com.pika.node"]],
				["launchctl", ["bootstrap", "gui/501", plistPath]],
				["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
			]);

			// Second run sees the plist already points at destPath and simply kickstarts without bootout/bootstrap.
			calls.length = 0;
			const second = await installMac.restartLocalNodeLaunchAgent({
				homeDir,
				uid: 501,
				destPath,
				probeSocket: async () => ({ reachable: false }),
				execFn: (file, args) => {
					calls.push([file, args]);
					return "";
				},
				log: () => {},
			});
			expect(second).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(calls).toEqual([
				["launchctl", ["print", "gui/501/com.pika.node"]],
				["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
			]);
		});
	});

	it("orchestrates pre-verify, quit, swap, post-verify, LaunchAgent kickstart, and relaunch", async () => {
		await withTempDirAsync("pika-install-full-", async (dir) => {
			const source = join(dir, "dist", "mac-arm64", "pika.app");
			const destDir = join(dir, "Applications");
			const dest = join(destDir, "pika.app");
			const homeDir = join(dir, "home");
			mkdirSync(join(source, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(source, "Contents", "MacOS", "pika"), "#!/bin/sh\n", { mode: 0o755 });
			writeFileSync(
				join(source, "Contents", "Info.plist"),
				"<plist><dict><key>CFBundleIdentifier</key><string>dev.pika.desktop</string><key>CFBundleShortVersionString</key><string>0.1.0</string></dict></plist>",
			);
			mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
			writeFileSync(join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist"), "<plist/>");

			const calls: Array<[string, string[]]> = [];
			const killed: Array<[number, string]> = [];
			let running = true;

			const res = await installMac.installMacApp({
				platform: "darwin",
				source,
				dest: destDir,
				homeDir,
				uid: 501,
				log: () => {},
				sleepFn: async () => {},
				killFn: (pid: number, sig: string) => {
					killed.push([pid, sig]);
					running = false;
				},
				execFn: (file: string, args: string[]) => {
					calls.push([file, args]);
					if (file === "ps") {
						return running ? ` 9001 ${dest}/Contents/MacOS/pika\n` : "";
					}
					if (file === "ditto") {
						const [, to] = args;
						mkdirSync(join(to!, "Contents", "MacOS"), { recursive: true });
						writeFileSync(join(to!, "Contents", "MacOS", "pika"), "#!/bin/sh\n");
						writeFileSync(join(to!, "Contents", "Info.plist"), "<plist/>");
					}
					return "";
				},
			});

			expect(res.destPath).toBe(dest);
			expect(res.launched).toBe(true);
			expect(res.nodeRestart).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(killed).toEqual([[9001, "SIGTERM"]]);
			expect(calls.map(([cmd, args]) => `${cmd} ${args[0]}`)).toEqual([
				"codesign --verify",
				"ps -axo",
				"ps -axo",
				`ditto ${source}`,
				"xattr -dr",
				"codesign --verify",
				"launchctl print",
				"launchctl kickstart",
				"open -a",
			]);
		});
	});

	it("matches and terminates leftover source dist/pika.app processes alongside /Applications/pika.app", () => {
		const dest = "/Applications/pika.app";
		const source = "/Users/dev/Code/pika/apps/desktop/dist/mac-arm64/pika.app";
		const psOutput = [
			` 1001 ${dest}/Contents/MacOS/pika`,
			` 1002 ${dest}/Contents/Frameworks/pika Helper (Renderer).app/Contents/MacOS/pika Helper (Renderer) --type=renderer`,
			` 2001 ${source}/Contents/MacOS/pika`,
			` 2002 ${source}/Contents/Frameworks/pika Helper.app/Contents/MacOS/pika Helper --type=gpu-process`,
			` 3001 /opt/homebrew/bin/node ${dest}/Contents/Resources/pika-node/packages/pika-node/src/cli.ts run`,
		].join("\n");

		expect(installMac.findAppProcesses(psOutput, [dest, source])).toEqual({
			mainPids: [1001, 2001],
			allPids: [1001, 1002, 2001, 2002],
		});
	});

	it("supports deferred backup cleanup in atomicSwapAppBundle with retries and idempotency", () => {
		withTempDir("pika-install-defer-cleanup-", (dir) => {
			const source = join(dir, "src", "pika.app");
			const dest = join(dir, "Applications", "pika.app");

			mkdirSync(join(source, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(source, "Contents", "version.txt"), "v2");
			mkdirSync(join(dest, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(dest, "Contents", "version.txt"), "v1");

			const rmCalls: Array<{ path: string; options: Parameters<typeof rmSync>[1] }> = [];
			const fakeDitto = (file: string, args: string[]) => {
				if (file === "ditto") {
					const [from, to] = args;
					mkdirSync(join(to!, "Contents", "MacOS"), { recursive: true });
					writeFileSync(join(to!, "Contents", "version.txt"), readFileSync(join(from!, "Contents", "version.txt"), "utf8"));
				}
				return "";
			};

			const swap = installMac.atomicSwapAppBundle(source, dest, {
				execFn: fakeDitto,
				rm: (target, options) => {
					rmCalls.push({ path: String(target), options });
					rmSync(target, options);
				},
				now: () => 5000,
				pid: 77,
				deferBackupCleanup: true,
			});

			expect(swap.replacedExisting).toBe(true);
			expect(readFileSync(join(dest, "Contents", "version.txt"), "utf8")).toBe("v2");
			expect(existsSync(swap.backupPath)).toBe(true);
			expect(rmCalls).toEqual([]);

			expect(swap.cleanupBackup()).toEqual({ removed: true });
			expect(existsSync(swap.backupPath)).toBe(false);
			expect(rmCalls).toEqual([
				{
					path: swap.backupPath,
					options: { recursive: true, force: true, maxRetries: 5, retryDelay: 200 },
				},
			]);

			// Calling cleanupBackup() a second time is an idempotent no-op.
			expect(swap.cleanupBackup()).toEqual({ removed: false, skipped: true });
			expect(rmCalls).toHaveLength(1);
		});
	});

	it("restarts com.pika.node before removing backupPath and logs a non-fatal warning on stubborn ENOTEMPTY", async () => {
		const createFixture = (dir: string) => {
			const source = join(dir, "dist", "mac-arm64", "pika.app");
			const destDir = join(dir, "Applications");
			const dest = join(destDir, "pika.app");
			const homeDir = join(dir, "home");

			mkdirSync(join(source, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(source, "Contents", "MacOS", "pika"), "#!/bin/sh\n", { mode: 0o755 });
			writeFileSync(
				join(source, "Contents", "Info.plist"),
				"<plist><dict><key>CFBundleIdentifier</key><string>dev.pika.desktop</string><key>CFBundleShortVersionString</key><string>0.2.0</string></dict></plist>",
			);

			mkdirSync(join(dest, "Contents", "Resources", "pika-node", "node_modules"), { recursive: true });
			writeFileSync(join(dest, "Contents", "Resources", "pika-node", "node_modules", "marker.txt"), "old-daemon");

			mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
			writeFileSync(join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist"), "<plist/>");

			return { source, destDir, dest, homeDir };
		};

		const simulateDitto = (to: string) => {
			mkdirSync(join(to, "Contents", "MacOS"), { recursive: true });
			writeFileSync(join(to, "Contents", "MacOS", "pika"), "#!/bin/sh\n");
			writeFileSync(join(to, "Contents", "Info.plist"), "<plist/>");
		};

		// 1. Verify launchctl kickstart runs BEFORE backupPath removal, and backupPath is removed before open -a.
		await withTempDirAsync("pika-install-order-", async (dir) => {
			const { source, destDir, dest, homeDir } = createFixture(dir);
			const expectedBackupPath = join(destDir, ".pika.app.backup-4242-9000");
			const timeline: string[] = [];
			let backupExistsAtKickstart = false;
			let backupRmOptions: Parameters<typeof rmSync>[1] | undefined;

			const res = await installMac.installMacApp({
				platform: "darwin",
				source,
				dest: destDir,
				homeDir,
				uid: 501,
				pid: 4242,
				now: () => 9000,
				log: () => {},
				rm: (target: Parameters<typeof rmSync>[0], options: Parameters<typeof rmSync>[1]) => {
					const targetPath = String(target);
					if (targetPath === expectedBackupPath) {
						timeline.push("rm backup");
						backupRmOptions = options;
					}
					rmSync(target, options);
				},
				execFn: (file: string, args: string[]) => {
					if (file === "ps") return "";
					if (file === "ditto") {
						timeline.push("ditto");
						simulateDitto(args[1]!);
						return "";
					}
					if (file === "launchctl" && args[0] === "kickstart") {
						backupExistsAtKickstart = existsSync(expectedBackupPath);
					}
					timeline.push(`${file} ${args[0]}`);
					return "";
				},
			});

			expect(res.destPath).toBe(dest);
			expect(res.replacedExisting).toBe(true);
			expect(res.nodeRestart).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(res.backupCleanup).toEqual({ removed: true });
			expect(res.launched).toBe(true);
			expect(backupExistsAtKickstart).toBe(true);
			expect(existsSync(expectedBackupPath)).toBe(false);
			expect(existsSync(join(dest, "Contents", "Resources", "pika-node", "node_modules", "marker.txt"))).toBe(false);
			expect(backupRmOptions).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			expect(timeline).toEqual([
				"codesign --verify",
				"ditto",
				"xattr -dr",
				"codesign --verify",
				"launchctl print",
				"launchctl kickstart",
				"rm backup",
				"open -a",
			]);
		});

		// 2. Verify backup cleanup still runs when restartNode is disabled or LaunchAgent is not-installed / not-loaded.
		for (const scenario of ["disabled", "not-installed", "not-loaded"] as const) {
			await withTempDirAsync(`pika-install-cleanup-${scenario}-`, async (dir) => {
				const { source, destDir, homeDir } = createFixture(dir);
				const expectedBackupPath = join(destDir, ".pika.app.backup-5151-1000");
				if (scenario === "not-installed") {
					rmSync(join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist"), { force: true });
				}

				const res = await installMac.installMacApp({
					platform: "darwin",
					source,
					dest: destDir,
					homeDir,
					uid: 501,
					pid: 5151,
					now: () => 1000,
					restartNode: scenario !== "disabled",
					log: () => {},
					execFn: (file: string, args: string[]) => {
						if (file === "ps") return "";
						if (file === "ditto") {
							simulateDitto(args[1]!);
							return "";
						}
						if (scenario === "not-loaded" && file === "launchctl" && args[0] === "print") {
							throw new Error("Could not find service");
						}
						return "";
					},
				});

				expect(res.replacedExisting, scenario).toBe(true);
				expect(res.nodeRestart, scenario).toEqual({ restarted: false, reason: scenario });
				expect(res.backupCleanup, scenario).toEqual({ removed: true });
				expect(existsSync(expectedBackupPath), `${scenario} should still remove backupPath`).toBe(false);
			});
		}

		// 3. Verify a stubborn ENOTEMPTY on backup cleanup logs a warning without aborting app launch.
		await withTempDirAsync("pika-install-enotempty-", async (dir) => {
			const { source, destDir, dest, homeDir } = createFixture(dir);
			const expectedBackupPath = join(destDir, ".pika.app.backup-6262-2000");
			const logs: string[] = [];
			const execCalls: Array<[string, string[]]> = [];

			const res = await installMac.installMacApp({
				platform: "darwin",
				source,
				dest: destDir,
				homeDir,
				uid: 501,
				pid: 6262,
				now: () => 2000,
				log: (msg: string) => logs.push(msg),
				rm: (target: Parameters<typeof rmSync>[0], options: Parameters<typeof rmSync>[1]) => {
					if (String(target) === expectedBackupPath) {
						const err = Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${expectedBackupPath}'`), {
							code: "ENOTEMPTY",
						});
						throw err;
					}
					rmSync(target, options);
				},
				execFn: (file: string, args: string[]) => {
					execCalls.push([file, args]);
					if (file === "ps") return "";
					if (file === "ditto") {
						simulateDitto(args[1]!);
						return "";
					}
					return "";
				},
			});

			expect(res.replacedExisting).toBe(true);
			expect(res.nodeRestart).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(res.backupCleanup?.removed).toBe(false);
			expect(res.backupCleanup?.error).toContain("ENOTEMPTY");
			expect(res.launched).toBe(true);
			expect(execCalls).toContainEqual(["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]]);
			expect(execCalls).toContainEqual(["open", ["-a", dest]]);
			expect(logs.some((line) => line.includes("Warning: could not remove backup bundle") && line.includes("ENOTEMPTY"))).toBe(true);
		});
	});

	it("supports --fast local dir signing (-c.mac.timestamp=none, skips 1Password & notarization) and --no-restart-node while blocking --dist/--require-notarize", () => {
		const parsed = buildMac.parseCliArgs(["--mode", "dir", "--fast", "--install", "--no-restart-node"]);
		expect(parsed.mode).toBe("dir");
		expect(parsed.fast).toBe(true);
		expect(parsed.install).toBe(true);
		expect(parsed.noRestartNode).toBe(true);

		expect(buildMac.shouldUseOnePassword(parsed, {}, { exists: () => true })).toBe(false);

		const plan = buildMac.resolveBuildPlan(parsed, {
			APPLE_API_KEY: "/tmp/key.p8",
			APPLE_API_KEY_ID: "ABC123",
			APPLE_API_ISSUER: "issuer-uuid",
		});
		expect(plan.fast).toBe(true);
		expect(plan.notarize).toBe(false);
		expect(plan.notarizeMode).toBe("disabled");
		expect(plan.args).toContain("-c.mac.timestamp=none");
		expect(plan.args).toContain("-c.mac.notarize=false");
		expect(plan.args).toContain("--dir");

		expect(() => buildMac.parseCliArgs(["--dist", "--fast"])).toThrow(/Cannot combine --fast with --mode dist/);
		expect(() => buildMac.parseCliArgs(["--dir", "--fast", "--require-notarize"])).toThrow(/Cannot combine --fast with --require-notarize/);
		expect(() => buildMac.buildElectronBuilderArgs({ mode: "dist", notarize: false, fast: true })).toThrow(/Cannot enable fast signing/);
		expect(() => buildMac.buildElectronBuilderArgs({ mode: "dir", notarize: true, fast: true })).toThrow(/Cannot enable fast signing/);
	});
});
