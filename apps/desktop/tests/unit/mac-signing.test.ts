import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface ParsedCliArgs {
	mode: "dir" | "dist";
	requireNotarize: boolean;
	noNotarize: boolean;
	noOp: boolean;
	dryRun: boolean;
	arch: "arm64" | "x64" | "universal" | null;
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
	buildElectronBuilderArgs: (options: { mode: string; notarize: boolean; arch?: string | null; configFile?: string }) => string[];
	resolveBuildPlan: (
		options: {
			mode?: string;
			requireNotarize?: boolean;
			noNotarize?: boolean;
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
	stageRtcHelperApp: (options?: {
		appRoot?: string;
		repoRoot?: string;
		env?: Record<string, string | undefined>;
		version?: string;
	}) => {
		staged: boolean;
		appPath: string;
		bundleId: string;
		source: { kind: "app" | "binary"; path: string } | null;
		cleanup: () => void;
	};
	pruneStagedPikaNode: (stageDir: string, arch?: string) => void;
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
		},
	) => Promise<number>;
}

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, "../..");
const buildMacScriptPath = resolve(desktopRoot, "scripts", "build-mac.mjs");

const buildMac = (await import(pathToFileURL(buildMacScriptPath).href)) as BuildMacModule;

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
			noOp: false,
			dryRun: false,
			arch: null,
			help: false,
		});
		expect(buildMac.parseCliArgs(["--mode=dist", "--", "--require-notarize", "--no-op", "--arm64", "--dry-run"])).toEqual({
			mode: "dist",
			requireNotarize: true,
			noNotarize: false,
			noOp: true,
			dryRun: true,
			arch: "arm64",
			help: false,
		});
		expect(buildMac.parseCliArgs(["--dir", "--no-notarize", "--universal"])).toEqual({
			mode: "dir",
			requireNotarize: false,
			noNotarize: true,
			noOp: false,
			dryRun: false,
			arch: "universal",
			help: false,
		});

		expect(buildMac.formatUsage()).toContain("--no-op");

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
			writeFileSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-arm64", "darwin-platform.node"), "arm64");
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
			expect(existsSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-arm64", "darwin-platform.node"))).toBe(true);
			expect(existsSync(join(nm, "@earendil-works", "pi-tui", "native", "darwin", "prebuilds", "darwin-x64"))).toBe(false);
			expect(existsSync(join(nm, "@earendil-works", "pi-tui", "native", "linux"))).toBe(false);
			expect(existsSync(join(dir, "packages", "pika-node", "tests"))).toBe(false);
			expect(existsSync(join(nm, "foo.js.map"))).toBe(false);
		});
	});
});
