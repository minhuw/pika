import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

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
async function waitUntil(pred: () => boolean, maxAttempts = 200, stepMs = 25): Promise<void> {
	for (let i = 0; i < maxAttempts && !pred(); i++) await new Promise((r) => setTimeout(r, stepMs));
}

type EnvMap = Record<string, string | undefined>;
type ApiKeySource = "APPLE_API_KEY" | "APPLE_API_KEY_CONTENT" | "APPLE_API_KEY_BASE64";
type Arch = "arm64" | "x64" | "universal" | null;
interface ParsedCliArgs {
	mode: "dir" | "dist";
	requireNotarize: boolean;
	noNotarize: boolean;
	fast: boolean;
	noOp: boolean;
	dryRun: boolean;
	arch: Arch;
	install: boolean;
	noLaunch: boolean;
	noRestartNode: boolean;
	dest: string | null;
	help: boolean;
}
interface BuildPlan {
	mode: "dir" | "dist";
	arch: Arch;
	configFile: string;
	fast: boolean;
	notarize: boolean;
	notarizeMode: "none" | "disabled" | "skipped-dir" | "api-key" | "apple-id" | "keychain-profile";
	apiKeySource: ApiKeySource | null;
	reason: string;
	credentialVars: string[];
	args: string[];
}
interface OnePasswordPaths {
	repoRoot?: string;
	cwd?: string;
	envFile?: string;
	withSecretsScript?: string;
	exists?: (path: string) => boolean;
}
interface BuildMacModule {
	shouldUseOnePassword: (parsed?: Partial<ParsedCliArgs>, env?: EnvMap, paths?: OnePasswordPaths) => boolean;
	buildOnePasswordReexecArgs: (opts: { scriptPath?: string; argv?: string[]; envFile?: string | null; nodePath?: string }) => string[];
	parseCliArgs: (argv: string[]) => ParsedCliArgs;
	parseInlineAppleApiKey: (source: string, rawValue: string) => string;
	materializeAppleApiKeyFile: (source: string, rawValue: string, opts?: { baseDir?: string }) => { dirPath: string; keyPath: string; cleanup: () => void };
	detectNotarizationConfig: (env?: EnvMap) => { mode: string; apiKeySource?: ApiKeySource; label: string; vars: string[] };
	buildElectronBuilderArgs: (opts: { mode: string; notarize: boolean; fast?: boolean; arch?: string | null; configFile?: string }) => string[];
	resolveBuildPlan: (opts: { mode?: string; requireNotarize?: boolean; noNotarize?: boolean; fast?: boolean; arch?: string | null }, env?: EnvMap) => BuildPlan;
	withPreparedBuildEnv: <T>(plan: BuildPlan, env: EnvMap, runner: (childEnv: EnvMap, cleanup?: () => void) => T | Promise<T>, opts?: { tempBaseDir?: string }) => Promise<T>;
	formatUsage: () => string;
	stageRtcHelperApp: (opts?: { appRoot?: string; repoRoot?: string; env?: EnvMap; version?: string }) => {
		staged: boolean;
		appPath: string;
		bundleId: string;
		source: { kind: "app" | "binary"; path: string } | null;
		cleanup: () => void;
	};
	pruneStagedPikaNode: (stageDir: string, arch?: string) => void;
	stagePikaNodeRuntime: (opts?: {
		appRoot?: string;
		repoRoot?: string;
		arch?: string;
		env?: EnvMap;
		execFile?: (file: string, args: string[], opts: Record<string, unknown>) => unknown;
	}) => { staged: boolean; stageDir: string; cliPath: string; cleanup: () => void };
	writeWorkspacePackageShim: (opts: { pkgName: string; stagedPkgDir: string; shimDir: string; relativePackagesDir: string }) => Record<string, string>;
	main: (argv?: string[], env?: EnvMap, opts?: Record<string, unknown>) => Promise<number>;
}
interface InstallMacModule {
	parseInstallArgs: (argv: string[]) => {
		source: string | null;
		dest: string | null;
		arch: Arch;
		launch: boolean;
		verify: boolean;
		restartNode: boolean;
		forceRestartNode: boolean;
		dryRun: boolean;
		help: boolean;
	};
	formatInstallUsage: () => string;
	getDistAppCandidates: (opts?: { appRoot?: string; arch?: string | null; hostArch?: string }) => string[];
	resolveSourceAppPath: (opts?: { source?: string | null; appRoot?: string; arch?: string | null; hostArch?: string; cwd?: string; homeDir?: string; exists?: (p: string) => boolean }) => string;
	resolveDestAppPath: (opts?: { dest?: string | null; cwd?: string; homeDir?: string }) => string;
	findAppProcesses: (psOutput: string, appPathOrPaths: string | string[]) => { mainPids: number[]; allPids: number[] };
	atomicSwapAppBundle: (
		sourcePath: string,
		destPath: string,
		opts?: Record<string, unknown>,
	) => { stagingPath: string; backupPath: string; replacedExisting: boolean; cleanupBackup: () => { removed: boolean; skipped?: boolean; error?: string } };
	restartLocalNodeLaunchAgent: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
	installMacApp: (opts?: Record<string, unknown>) => Promise<{
		sourcePath: string;
		destPath: string;
		dryRun: boolean;
		replacedExisting?: boolean;
		backupCleanup?: { removed: boolean; skipped?: boolean; error?: string };
		launched?: boolean;
		nodeRestart?: { restarted: boolean; reason?: string; serviceTarget?: string };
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
	const t = raw.trim();
	if (t === "null" || t === "~") return null;
	if (t === "true" || t === "false") return t === "true";
	return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
}

function parseSimpleBuilderYaml(source: string): Record<string, YamlValue> {
	const result: Record<string, YamlValue> = {};
	let topKey: string | null = null;
	let nestedListKey: string | null = null;
	for (const rawLine of source.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const indent = rawLine.length - rawLine.trimStart().length;
		if (indent === 0) {
			nestedListKey = null;
			const m = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(trimmed);
			if (!m) continue;
			topKey = m[1]!;
			result[topKey] = m[2]?.trim() ? parseYamlScalar(m[2]) : {};
		} else if (indent === 2 && topKey) {
			if (trimmed.startsWith("- ")) {
				if (!Array.isArray(result[topKey])) result[topKey] = [];
				(result[topKey] as YamlScalar[]).push(parseYamlScalar(trimmed.slice(2)));
				nestedListKey = null;
				continue;
			}
			const m = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(trimmed);
			const parent = result[topKey];
			if (!m || !parent || typeof parent !== "object" || Array.isArray(parent)) continue;
			const subVal = (m[2] ?? "").trim();
			parent[m[1]!] = subVal ? parseYamlScalar(subVal) : [];
			nestedListKey = subVal ? null : m[1]!;
		} else if (indent === 4 && topKey && nestedListKey && trimmed.startsWith("- ")) {
			const parent = result[topKey];
			if (parent && typeof parent === "object" && !Array.isArray(parent) && Array.isArray(parent[nestedListKey])) {
				(parent[nestedListKey] as YamlScalar[]).push(parseYamlScalar(trimmed.slice(2)));
			}
		}
	}
	return result;
}

const FAKE_PEM_BODY = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgFAKEKEYDATA1234567890";
const FAKE_P8_PEM = `-----BEGIN PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END PRIVATE KEY-----\n`;
const FAKE_P8_ESCAPED = `-----BEGIN PRIVATE KEY-----\\n${FAKE_PEM_BODY}\\n-----END PRIVATE KEY-----`;
const FAKE_P8_BASE64 = Buffer.from(FAKE_P8_PEM, "utf8").toString("base64");
const API_META = { APPLE_API_KEY_ID: "ABC123DEF4", APPLE_API_ISSUER: "12345678-1234-1234-1234-1234567890ab" };
const FULL_API_KEY_ENV = { APPLE_API_KEY: "/tmp/AuthKey_ABC123DEF4.p8", ...API_META };
const FULL_API_KEY_CONTENT_ENV = { APPLE_API_KEY_CONTENT: FAKE_P8_PEM, ...API_META };
const FULL_API_KEY_BASE64_ENV = { APPLE_API_KEY_BASE64: FAKE_P8_BASE64, ...API_META };
const FULL_APPLE_ID_ENV = { APPLE_ID: "release@example.com", APPLE_APP_SPECIFIC_PASSWORD: "abcd-efgh-ijkl-mnop", APPLE_TEAM_ID: "TEAM123456" };
const DEFAULT_CLI_ARGS: ParsedCliArgs = {
	mode: "dist",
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
};

const simulateDittoBundle = (to: string, versionText?: string) => {
	mkdirSync(join(to, "Contents", "MacOS"), { recursive: true });
	if (versionText !== undefined) {
		writeFileSync(join(to, "Contents", "version.txt"), versionText);
	} else {
		writeFileSync(join(to, "Contents", "MacOS", "pika"), "#!/bin/sh\n");
		writeFileSync(join(to, "Contents", "Info.plist"), "<plist/>");
	}
};

const makeVersionDitto = () => (file: string, args: string[]) => {
	if (file === "ditto") simulateDittoBundle(args[1]!, readFileSync(join(args[0]!, "Contents", "version.txt"), "utf8"));
	return "";
};

function seedInstallFixture(dir: string, version = "0.1.0", withOldNodeModules = false) {
	const source = join(dir, "dist", "mac-arm64", "pika.app");
	const destDir = join(dir, "Applications");
	const dest = join(destDir, "pika.app");
	const homeDir = join(dir, "home");
	mkdirSync(join(source, "Contents", "MacOS"), { recursive: true });
	writeFileSync(join(source, "Contents", "MacOS", "pika"), "#!/bin/sh\n", { mode: 0o755 });
	writeFileSync(
		join(source, "Contents", "Info.plist"),
		`<plist><dict><key>CFBundleIdentifier</key><string>dev.pika.desktop</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
	);
	if (withOldNodeModules) {
		mkdirSync(join(dest, "Contents", "Resources", "pika-node", "node_modules"), { recursive: true });
		writeFileSync(join(dest, "Contents", "Resources", "pika-node", "node_modules", "marker.txt"), "old-daemon");
	}
	mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
	writeFileSync(join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist"), "<plist/>");
	return { source, destDir, dest, homeDir };
}

describe("macOS notarization credential detection", () => {
	it.each([
		["empty env", {}, { mode: "none", label: "none", vars: [] }],
		["blank values", { APPLE_API_KEY: "   ", APPLE_API_KEY_CONTENT: "  ", APPLE_API_KEY_BASE64: "\n", APPLE_ID: "", APPLE_TEAM_ID: "\t" }, { mode: "none", label: "none", vars: [] }],
		["API key path", FULL_API_KEY_ENV, { mode: "api-key", apiKeySource: "APPLE_API_KEY", vars: ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"] }],
		["API key PEM", FULL_API_KEY_CONTENT_ENV, { mode: "api-key", apiKeySource: "APPLE_API_KEY_CONTENT", vars: ["APPLE_API_KEY_CONTENT", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"] }],
		["API key escaped PEM", { ...FULL_API_KEY_CONTENT_ENV, APPLE_API_KEY_CONTENT: FAKE_P8_ESCAPED }, { mode: "api-key", apiKeySource: "APPLE_API_KEY_CONTENT" }],
		["API key wrapped base64", { ...FULL_API_KEY_BASE64_ENV, APPLE_API_KEY_BASE64: `${FAKE_P8_BASE64.slice(0, 32)}\n${FAKE_P8_BASE64.slice(32)}` }, { mode: "api-key", apiKeySource: "APPLE_API_KEY_BASE64", vars: ["APPLE_API_KEY_BASE64", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"] }],
		["API key path + TEAM_ID", { ...FULL_API_KEY_ENV, APPLE_TEAM_ID: "TEAM123456" }, { mode: "api-key" }],
		["API key content + TEAM_ID", { ...FULL_API_KEY_CONTENT_ENV, APPLE_TEAM_ID: "TEAM123456" }, { mode: "api-key" }],
		["Apple ID", FULL_APPLE_ID_ENV, { mode: "apple-id", vars: ["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"] }],
		["Keychain profile", { APPLE_KEYCHAIN_PROFILE: "pika-notary" }, { mode: "keychain-profile", vars: ["APPLE_KEYCHAIN_PROFILE"] }],
		["Keychain profile + path", { APPLE_KEYCHAIN_PROFILE: "pika-notary", APPLE_KEYCHAIN: "/tmp/notary.keychain-db" }, { mode: "keychain-profile", vars: ["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"] }],
	])("detects %s", (_label, env, expected) => {
		expect(buildMac.detectNotarizationConfig(env)).toMatchObject(expected);
	});

	it.each([
		["path + content", { ...FULL_API_KEY_ENV, APPLE_API_KEY_CONTENT: FAKE_P8_PEM }, /Conflicting App Store Connect API key sources.*APPLE_API_KEY, APPLE_API_KEY_CONTENT/],
		["path + base64", { ...FULL_API_KEY_ENV, APPLE_API_KEY_BASE64: FAKE_P8_BASE64 }, /Conflicting App Store Connect API key sources.*APPLE_API_KEY, APPLE_API_KEY_BASE64/],
		["content + base64", { ...FULL_API_KEY_CONTENT_ENV, APPLE_API_KEY_BASE64: FAKE_P8_BASE64 }, /Conflicting App Store Connect API key sources.*APPLE_API_KEY_CONTENT, APPLE_API_KEY_BASE64/],
		["all 3 API sources", { APPLE_API_KEY: "/tmp/key.p8", APPLE_API_KEY_CONTENT: FAKE_P8_PEM, APPLE_API_KEY_BASE64: FAKE_P8_BASE64 }, /Conflicting App Store Connect API key sources.*APPLE_API_KEY, APPLE_API_KEY_CONTENT, APPLE_API_KEY_BASE64/],
		["partial API path only", { APPLE_API_KEY: "/tmp/key.p8" }, /Incomplete App Store Connect API key.*missing APPLE_API_KEY_ID, APPLE_API_ISSUER/],
		["partial API path + id", { APPLE_API_KEY: "/tmp/key.p8", APPLE_API_KEY_ID: "ABC123DEF4" }, /Incomplete App Store Connect API key.*missing APPLE_API_ISSUER/],
		["partial API content only", { APPLE_API_KEY_CONTENT: FAKE_P8_PEM }, /Incomplete App Store Connect API key.*set APPLE_API_KEY_CONTENT.*missing APPLE_API_KEY_ID, APPLE_API_ISSUER/],
		["partial API base64 + id", { APPLE_API_KEY_BASE64: FAKE_P8_BASE64, APPLE_API_KEY_ID: "ABC123DEF4" }, /Incomplete App Store Connect API key.*set APPLE_API_KEY_BASE64, APPLE_API_KEY_ID.*missing APPLE_API_ISSUER/],
		["partial API issuer only", { APPLE_API_ISSUER: "issuer-uuid" }, /Incomplete App Store Connect API key.*missing APPLE_API_KEY, APPLE_API_KEY_ID/],
		["partial Apple ID only", { APPLE_ID: "dev@example.com" }, /Incomplete Apple ID.*missing APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID/],
		["partial Apple ID + pass", { APPLE_ID: "dev@example.com", APPLE_APP_SPECIFIC_PASSWORD: "xxxx-xxxx-xxxx-xxxx" }, /Incomplete Apple ID.*missing APPLE_TEAM_ID/],
		["partial TEAM_ID only", { APPLE_TEAM_ID: "TEAM123456" }, /Incomplete Apple ID.*missing APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD/],
		["partial keychain only", { APPLE_KEYCHAIN: "/tmp/notary.keychain-db" }, /Incomplete Keychain.*missing APPLE_KEYCHAIN_PROFILE/],
		["conflict api-key + apple-id", { ...FULL_API_KEY_ENV, ...FULL_APPLE_ID_ENV }, /Conflicting notarization credentials.*api-key and apple-id/],
		["conflict api-key content + apple-id", { ...FULL_API_KEY_CONTENT_ENV, ...FULL_APPLE_ID_ENV }, /Conflicting notarization credentials.*api-key and apple-id/],
		["conflict api-key + keychain", { ...FULL_API_KEY_ENV, APPLE_KEYCHAIN_PROFILE: "pika-notary" }, /Conflicting notarization credentials.*api-key and keychain-profile/],
	])("fails fast on %s", (_label, env, pattern) => {
		expect(() => buildMac.detectNotarizationConfig(env)).toThrow(pattern);
	});

	it("rejects invalid PEM content and invalid base64 without echoing secret values", () => {
		const secretSentinel = "SECRET_UNEXPECTED_VALUE_99999";
		expect(() => buildMac.detectNotarizationConfig({ APPLE_API_KEY_CONTENT: secretSentinel, ...API_META })).toThrow(/Invalid APPLE_API_KEY_CONTENT.*BEGIN PRIVATE KEY/);
		try {
			buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", secretSentinel);
			expect.unreachable("should have rejected non-PEM content");
		} catch (error) {
			expect(error instanceof Error ? error.message : String(error)).not.toContain(secretSentinel);
		}
		for (const [src, val, re] of [
			["APPLE_API_KEY_CONTENT", "op://Pika/Apple Notary/private_key", /Invalid APPLE_API_KEY_CONTENT/],
			["APPLE_API_KEY_CONTENT", "-----BEGIN CERTIFICATE-----\nMIIFAKE\n-----END CERTIFICATE-----", /Invalid APPLE_API_KEY_CONTENT/],
			["APPLE_API_KEY_CONTENT", "-----BEGIN PRIVATE KEY-----\n   \n-----END PRIVATE KEY-----", /Invalid APPLE_API_KEY_CONTENT.*empty/],
			["APPLE_API_KEY_CONTENT", "-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----\nBBB\n-----END PRIVATE KEY-----", /Invalid APPLE_API_KEY_CONTENT.*single/],
			["APPLE_API_KEY_BASE64", "!!!not-base64!!!", /Invalid APPLE_API_KEY_BASE64.*base64/],
			["APPLE_API_KEY_BASE64", Buffer.from("just plain text", "utf8").toString("base64"), /Invalid APPLE_API_KEY_BASE64.*BEGIN PRIVATE KEY/],
		] as const) {
			expect(() => buildMac.parseInlineAppleApiKey(src, val)).toThrow(re);
		}
	});

	it("normalizes single-line space-collapsed PEM fields (e.g. from 1Password password/text fields) to 64-char wrapped PEM", () => {
		const b64Body = "A".repeat(64) + "B".repeat(64) + "C".repeat(12);
		const collapsed = `-----BEGIN PRIVATE KEY----- ${b64Body.slice(0, 64)} ${b64Body.slice(64, 128)} ${b64Body.slice(128)} -----END PRIVATE KEY-----`;
		expect(buildMac.parseInlineAppleApiKey("APPLE_API_KEY_CONTENT", collapsed)).toBe(
			`-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\n${"B".repeat(64)}\n${"C".repeat(12)}\n-----END PRIVATE KEY-----\n`,
		);
	});
});

describe("inline .p8 temp file materialization and guaranteed cleanup", () => {
	it("writes normalized PEM from APPLE_API_KEY_CONTENT (including escaped \\n) and APPLE_API_KEY_BASE64 to a 0600 file inside a 0700 dir and cleans up", () => {
		withTempDir("pika-mac-p8-test-", (baseDir) => {
			for (const [src, raw] of [
				["APPLE_API_KEY_CONTENT", FAKE_P8_ESCAPED],
				["APPLE_API_KEY_BASE64", `${FAKE_P8_BASE64}\r\n`],
			] as const) {
				const mat = buildMac.materializeAppleApiKeyFile(src, raw, { baseDir });
				try {
					expect(existsSync(mat.dirPath)).toBe(true);
					expect(existsSync(mat.keyPath)).toBe(true);
					expect(statSync(mat.dirPath).mode & 0o777).toBe(0o700);
					expect(statSync(mat.keyPath).mode & 0o777).toBe(0o600);
					expect(readFileSync(mat.keyPath, "utf8")).toBe(FAKE_P8_PEM);
				} finally {
					mat.cleanup();
					mat.cleanup();
				}
				expect(existsSync(mat.keyPath)).toBe(false);
				expect(existsSync(mat.dirPath)).toBe(false);
			}
			expect(readdirSync(baseDir)).toEqual([]);
		});
	});

	it("does not leave any temp directory behind when PEM validation fails", () => {
		withTempDir("pika-mac-p8-invalid-", (baseDir) => {
			expect(() => buildMac.materializeAppleApiKeyFile("APPLE_API_KEY_CONTENT", "not-a-pem", { baseDir })).toThrow(/Invalid APPLE_API_KEY_CONTENT/);
			expect(readdirSync(baseDir)).toEqual([]);
		});
	});

	it("sets APPLE_API_KEY only in child env, strips inline key vars, and cleans up on both success and failure", async () => {
		await withTempDirAsync("pika-mac-prepared-env-", async (tempBaseDir) => {
			const callerEnv: EnvMap = { ...FULL_API_KEY_CONTENT_ENV };
			let observedKeyPath = "";
			await buildMac.withPreparedBuildEnv(
				buildMac.resolveBuildPlan({ mode: "dist" }, callerEnv),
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
					expect(childEnv.APPLE_API_KEY_ID).toBe(API_META.APPLE_API_KEY_ID);
					expect(childEnv.APPLE_API_ISSUER).toBe(API_META.APPLE_API_ISSUER);
				},
				{ tempBaseDir },
			);
			expect(existsSync(observedKeyPath)).toBe(false);
			expect(readdirSync(tempBaseDir)).toEqual([]);
			expect(callerEnv.APPLE_API_KEY).toBeUndefined();
			expect(callerEnv.APPLE_API_KEY_CONTENT).toBe(FAKE_P8_PEM);

			let failedKeyPath = "";
			const base64Env: EnvMap = { ...FULL_API_KEY_BASE64_ENV };
			await expect(
				buildMac.withPreparedBuildEnv(
					buildMac.resolveBuildPlan({ mode: "dist" }, base64Env),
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

			const rawPemInPathEnv: EnvMap = { APPLE_API_KEY: FAKE_P8_PEM, ...API_META };
			const rawPemPlan = buildMac.resolveBuildPlan({ mode: "dist" }, rawPemInPathEnv);
			await expect(buildMac.withPreparedBuildEnv(rawPemPlan, rawPemInPathEnv, () => undefined, { tempBaseDir })).rejects.toThrow(
				/APPLE_API_KEY must be a path to a \.p8 file on disk/,
			);
			try {
				await buildMac.withPreparedBuildEnv(rawPemPlan, rawPemInPathEnv, () => undefined, { tempBaseDir });
			} catch (error) {
				expect(error instanceof Error ? error.message : String(error)).not.toContain(FAKE_PEM_BODY);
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
				`#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ keyPath: process.env.APPLE_API_KEY ?? null, hasContent: process.env.APPLE_API_KEY_CONTENT !== undefined, hasBase64: process.env.APPLE_API_KEY_BASE64 !== undefined }));\nsetTimeout(() => {}, 30000);\n`,
				{ mode: 0o755 },
			);
			chmodSync(fakeBuilder, 0o755);

			const runnerScript = join(workDir, "run-main.mjs");
			writeFileSync(
				runnerScript,
				`import { main } from ${JSON.stringify(pathToFileURL(buildMacScriptPath).href)};\ntry { process.exitCode = await main(["--mode", "dist", "--no-op"], process.env, { appRoot: ${JSON.stringify(fakeAppRoot)}, builderBin: ${JSON.stringify(fakeBuilder)}, tempBaseDir: ${JSON.stringify(tempBaseDir)}, platform: "darwin" }); } catch { process.exitCode = 1; }\n`,
			);

			const child = spawn(process.execPath, [runnerScript], { cwd: workDir, env: { PATH: process.env.PATH, CI: "true", ...FULL_API_KEY_CONTENT_ENV }, stdio: "ignore" });
			await waitUntil(() => existsSync(readyFile), 200, 25);
			expect(existsSync(readyFile)).toBe(true);
			const observed = JSON.parse(readFileSync(readyFile, "utf8")) as { keyPath: string | null; hasContent: boolean; hasBase64: boolean };
			expect(observed.keyPath).toBeTruthy();
			expect(observed.hasContent).toBe(false);
			expect(observed.hasBase64).toBe(false);
			expect(existsSync(observed.keyPath!)).toBe(true);

			child.kill("SIGTERM");
			await new Promise<void>((r) => child.once("close", () => r()));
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
		const paths: OnePasswordPaths = { repoRoot: fakeRepoRoot, cwd: "/fake/repo/apps/desktop", exists: (p) => existing.has(p) };

		for (const [parsed, env, expected, customPaths] of [
			[{}, {}, true, paths],
			[{ noOp: false, help: false }, {}, true, paths],
			[{}, { CI: "false", GITHUB_ACTIONS: "0", PIKA_NO_OP: "0", PIKA_SECRETS_LOADED: "false" }, true, paths],
			[{}, { CI: "true" }, false, paths],
			[{}, { CI: "TRUE" }, false, paths],
			[{}, { CI: "1" }, false, paths],
			[{}, { GITHUB_ACTIONS: "true" }, false, paths],
			[{}, { GITHUB_ACTIONS: "1" }, false, paths],
			[{}, { PIKA_NO_OP: "1" }, false, paths],
			[{}, { PIKA_NO_OP: "true" }, false, paths],
			[{}, { PIKA_SECRETS_LOADED: "1" }, false, paths],
			[{}, { PIKA_SECRETS_LOADED: "true" }, false, paths],
			[{ noOp: true }, {}, false, paths],
			[{ help: true }, {}, false, paths],
			[{}, {}, false, { ...paths, exists: (p: string) => p === fakeScript }],
			[{}, {}, false, { ...paths, exists: (p: string) => p === fakeEnvOp }],
		] as Array<[Partial<ParsedCliArgs>, EnvMap, boolean, OnePasswordPaths]>) {
			expect(buildMac.shouldUseOnePassword(parsed, env, customPaths)).toBe(expected);
		}

		const customExisting = new Set([fakeScript, "/custom/.env.op.local", "/fake/repo/apps/desktop/local.env.op", "/fake/repo/.env.op.local"]);
		const customPaths: OnePasswordPaths = { repoRoot: fakeRepoRoot, cwd: "/fake/repo/apps/desktop", exists: (p) => customExisting.has(p) };
		for (const [envFile, expected] of [
			["/custom/.env.op.local", true],
			["local.env.op", true],
			[".env.op.local", true],
			["/does/not/exist", false],
		] as const) {
			expect(buildMac.shouldUseOnePassword({}, { PIKA_OP_ENV_FILE: envFile }, customPaths)).toBe(expected);
		}
	});

	it("builds with-secrets.sh --scope macos re-exec arguments cleanly", () => {
		const base = { scriptPath: "/repo/apps/desktop/scripts/build-mac.mjs", nodePath: "/usr/local/bin/node" };
		expect(buildMac.buildOnePasswordReexecArgs({ ...base, argv: ["--mode", "dist", "--require-notarize"] })).toEqual([
			"--scope", "macos", "--", "/usr/local/bin/node", "/repo/apps/desktop/scripts/build-mac.mjs", "--no-op", "--mode", "dist", "--require-notarize",
		]);
		expect(buildMac.buildOnePasswordReexecArgs({ ...base, argv: ["--mode", "dist"], envFile: "/repo/.env.op.local" })).toEqual([
			"--scope", "macos", "--env-file", "/repo/.env.op.local", "--", "/usr/local/bin/node", "/repo/apps/desktop/scripts/build-mac.mjs", "--no-op", "--mode", "dist",
		]);
	});

	it("re-execs scripts/with-secrets.sh --scope macos locally when .env.op exists and never invokes it on CI or --no-op", async () => {
		await withTempDirAsync("pika-mac-op-reexec-", async (fakeRepo) => {
			const scriptsDir = join(fakeRepo, "scripts");
			const tempBaseDir = join(fakeRepo, "tmp");
			const envOpPath = join(fakeRepo, ".env.op");
			const sentinelPath = join(fakeRepo, "with-secrets-invoked.json");
			mkdirSync(scriptsDir, { recursive: true });
			mkdirSync(tempBaseDir, { recursive: true });
			writeFileSync(envOpPath, "APPLE_API_KEY_ID=op://Pika/Apple/key_id\n");

			const fakeWithSecrets = join(scriptsDir, "with-secrets.sh");
			writeFileSync(
				fakeWithSecrets,
				[
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					`${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' ${JSON.stringify(sentinelPath)} "$@"`,
					'while [ "$#" -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done',
					"export PIKA_SECRETS_LOADED=1",
					`export APPLE_API_KEY_CONTENT='${FAKE_P8_PEM}'`,
					`export APPLE_API_KEY_ID="${API_META.APPLE_API_KEY_ID}"`,
					`export APPLE_API_ISSUER="${API_META.APPLE_API_ISSUER}"`,
					'exec "$@"',
				].join("\n"),
				{ mode: 0o755 },
			);
			chmodSync(fakeWithSecrets, 0o755);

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

			rmSync(sentinelPath, { force: true });
			for (const [label, args, extraEnv] of [
				["CI=true", ["--mode", "dist", "--dry-run"], { CI: "true" }],
				["GITHUB_ACTIONS=true", ["--mode", "dist", "--dry-run"], { GITHUB_ACTIONS: "true" }],
				["PIKA_NO_OP=1", ["--mode", "dist", "--dry-run"], { PIKA_NO_OP: "1" }],
				["PIKA_SECRETS_LOADED=1", ["--mode", "dist", "--dry-run"], { PIKA_SECRETS_LOADED: "1" }],
				["--no-op", ["--mode", "dist", "--no-op", "--dry-run"], {}],
			] as const) {
				const code = await buildMac.main(
					[...args],
					{ PATH: process.env.PATH, ...extraEnv, ...FULL_API_KEY_CONTENT_ENV },
					{ repoRoot: fakeRepo, withSecretsScript: fakeWithSecrets, envFile: envOpPath },
				);
				expect(code, label).toBe(0);
				expect(existsSync(sentinelPath), `${label} must not invoke with-secrets.sh`).toBe(false);
			}
		});
	});
});

describe("build-mac CLI parsing, build plan resolution, and electron-builder args", () => {
	it("parses CLI flags including pnpm `--` separator, --no-op, mode aliases, and arch flags", () => {
		expect(buildMac.parseCliArgs(["--mode", "dir"])).toEqual({ ...DEFAULT_CLI_ARGS, mode: "dir" });
		expect(buildMac.parseCliArgs(["--mode=dist", "--", "--require-notarize", "--no-op", "--arm64", "--dry-run"])).toEqual({
			...DEFAULT_CLI_ARGS,
			requireNotarize: true,
			noOp: true,
			dryRun: true,
			arch: "arm64",
		});
		expect(buildMac.parseCliArgs(["--dir", "--no-notarize", "--universal", "--install", "--no-launch", "--dest=/tmp/Apps"])).toEqual({
			...DEFAULT_CLI_ARGS,
			mode: "dir",
			noNotarize: true,
			arch: "universal",
			install: true,
			noLaunch: true,
			dest: "/tmp/Apps",
		});
		expect(buildMac.formatUsage()).toContain("--no-op");
		expect(buildMac.formatUsage()).toContain("--install");
		for (const [args, re] of [
			[["--require-notarize", "--no-notarize"], /Cannot combine --require-notarize and --no-notarize/],
			[["--arm64", "--x64"], /Conflicting architecture flags/],
			[["--mode", "invalid"], /Invalid or missing value for --mode/],
			[["--bogus"], /Unknown argument: --bogus/],
		] as const) {
			expect(() => buildMac.parseCliArgs([...args])).toThrow(re);
		}
	});

	it.each([
		[{ mode: "dir", notarize: false }, ["--mac", "--dir", "--publish", "never", "-c", "electron-builder.mac.yml", "-c.mac.notarize=false"]],
		[{ mode: "dist", notarize: true }, ["--mac", "--publish", "never", "-c", "electron-builder.mac.yml", "-c.mac.notarize=true"]],
		[{ mode: "dist", notarize: false, arch: "arm64" }, ["--mac", "--publish", "never", "-c", "electron-builder.mac.yml", "-c.mac.notarize=false", "--arm64"]],
	])("constructs electron-builder CLI args for %j", (opts, expected) => {
		expect(buildMac.buildElectronBuilderArgs(opts)).toEqual(expected);
	});

	it.each([
		["dir skips by default", { mode: "dir" }, FULL_API_KEY_ENV, { notarize: false, notarizeMode: "skipped-dir", apiKeySource: null }, ["--dir", "-c.mac.notarize=false"]],
		["dir forced with --require-notarize", { mode: "dir", requireNotarize: true }, FULL_API_KEY_ENV, { notarize: true, notarizeMode: "api-key", apiKeySource: "APPLE_API_KEY" }, ["--dir", "-c.mac.notarize=true"]],
		["dist no creds", { mode: "dist" }, {}, { notarize: false, notarizeMode: "none" }, ["-c.mac.notarize=false"]],
		["dist api-key file", { mode: "dist" }, FULL_API_KEY_ENV, { notarize: true, notarizeMode: "api-key", apiKeySource: "APPLE_API_KEY" }, ["-c.mac.notarize=true"]],
		["dist api-key content", { mode: "dist" }, FULL_API_KEY_CONTENT_ENV, { notarize: true, notarizeMode: "api-key", apiKeySource: "APPLE_API_KEY_CONTENT" }, ["-c.mac.notarize=true"]],
		["dist api-key base64", { mode: "dist" }, FULL_API_KEY_BASE64_ENV, { notarize: true, notarizeMode: "api-key", apiKeySource: "APPLE_API_KEY_BASE64" }, ["-c.mac.notarize=true"]],
		["dist apple-id", { mode: "dist" }, FULL_APPLE_ID_ENV, { notarize: true, notarizeMode: "apple-id" }, ["-c.mac.notarize=true"]],
		["dist --no-notarize full creds", { mode: "dist", noNotarize: true }, FULL_API_KEY_ENV, { notarize: false, notarizeMode: "disabled" }, ["-c.mac.notarize=false"]],
		["dist --no-notarize partial creds", { mode: "dist", noNotarize: true }, { APPLE_TEAM_ID: "TEAM123456" }, { notarize: false, notarizeMode: "disabled" }, ["-c.mac.notarize=false"]],
	])("resolveBuildPlan: %s", (_label, opts, env, expected, requiredArgs) => {
		const plan = buildMac.resolveBuildPlan(opts, env);
		expect(plan).toMatchObject(expected);
		for (const arg of requiredArgs) expect(plan.args).toContain(arg);
		if (opts.mode === "dist") expect(plan.args).not.toContain("--dir");
		if (expected.notarizeMode === "none") expect(plan.reason).toContain("no notarization credentials set");
	});

	it("enforces --require-notarize when credentials are missing or partial", () => {
		expect(() => buildMac.resolveBuildPlan({ mode: "dist", requireNotarize: true }, {})).toThrow(/Notarization is required \(--require-notarize\)/);
		expect(() => buildMac.resolveBuildPlan({ mode: "dist", requireNotarize: true }, { APPLE_API_KEY: "/tmp/key.p8" })).toThrow(/Incomplete App Store Connect API key/);
	});

	it("supports --dry-run end-to-end without leaking secret values or creating temp .p8 files", () => {
		withTempDir("pika-mac-dry-run-tmp-", (isolatedTmpDir) => {
			const runDry = (args: string[], env: EnvMap) =>
				spawnSync(process.execPath, [buildMacScriptPath, ...args], {
					cwd: desktopRoot,
					env: { PATH: process.env.PATH, TMPDIR: isolatedTmpDir, ...env },
					encoding: "utf8",
				});

			const secretPassword = "super-secret-app-password-value";
			for (const [args, env, mustContain, mustNotContain] of [
				[["--mode", "dist", "--dry-run"], { CI: "true", APPLE_ID: "release@example.com", APPLE_APP_SPECIFIC_PASSWORD: secretPassword, APPLE_TEAM_ID: "TEAM123456" }, ["notarization=enabled", "-c.mac.notarize=true"], secretPassword],
				[["--mode", "dist", "--require-notarize", "--dry-run"], { CI: "true", ...FULL_API_KEY_CONTENT_ENV }, ["notarization=enabled", "APPLE_API_KEY_CONTENT"], FAKE_PEM_BODY],
				[["--mode", "dist", "--require-notarize", "--dry-run"], { PIKA_NO_OP: "1", ...FULL_API_KEY_BASE64_ENV }, ["notarization=enabled", "APPLE_API_KEY_BASE64"], FAKE_P8_BASE64],
			] as Array<[string[], EnvMap, string[], string]>) {
				const res = runDry(args, env);
				expect(res.status).toBe(0);
				for (const s of mustContain) expect(res.stdout).toContain(s);
				expect(res.stdout).not.toContain(mustNotContain);
				expect(res.stderr).not.toContain(mustNotContain);
			}
			expect(readdirSync(isolatedTmpDir)).toEqual([]);

			const missing = runDry(["--mode", "dist", "--require-notarize", "--dry-run"], { PIKA_NO_OP: "1" });
			expect(missing.status).toBe(1);
			expect(missing.stderr).toContain("Notarization is required (--require-notarize)");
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

	it("keeps apps/desktop/electron-builder.yml strictly unsigned and configures electron-builder.mac.yml for Hardened Runtime Developer ID signing", () => {
		const unsigned = parseSimpleBuilderYaml(readFileSync(resolve(desktopRoot, "electron-builder.yml"), "utf8"));
		expect(unsigned).toMatchObject({
			afterPack: "scripts/after-pack.mjs",
			npmRebuild: false,
			mac: { identity: null, hardenedRuntime: false, target: ["dir"] },
		});

		const signed = parseSimpleBuilderYaml(readFileSync(resolve(desktopRoot, "electron-builder.mac.yml"), "utf8"));
		const mac = signed.mac as Record<string, YamlScalar | YamlScalar[]>;
		expect(signed).toMatchObject({
			appId: "dev.pika.desktop",
			productName: "pika",
			afterPack: "scripts/after-pack.mjs",
			forceCodeSigning: true,
			npmRebuild: false,
			dmg: { sign: false },
		});
		expect(mac.identity).toBeUndefined();
		expect(mac).toMatchObject({
			hardenedRuntime: true,
			gatekeeperAssess: false,
			strictVerify: true,
			entitlements: "build/entitlements.mac.plist",
			entitlementsInherit: "build/entitlements.mac.plist",
			notarize: false,
			target: ["dmg", "zip"],
		});
	});

	it("wires pack:local (unsigned), pack:mac:signed, and dist:mac scripts in apps/desktop/package.json", () => {
		const pkg = JSON.parse(readFileSync(resolve(desktopRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
		expect(pkg.scripts).toMatchObject({
			"pack:local": "pnpm run build && PIKA_SKIP_STAGE_PIKA_NODE=1 electron-builder --dir -c electron-builder.yml",
			"pack:mac:signed": "pnpm run build && node scripts/build-mac.mjs --mode dir",
			"dist:mac": "pnpm run build && node scripts/build-mac.mjs --mode dist",
			"install:mac": "node scripts/install-mac.mjs",
			"build:install:mac": "pnpm run build && node scripts/build-mac.mjs --mode dir --no-op --install",
		});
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

			const staged = buildMac.stageRtcHelperApp({ appRoot: fakeAppRoot, repoRoot: dir, env: { PIKA_RTC_HELPER_BIN: fakeBin } });
			try {
				expect(staged).toMatchObject({ staged: true, bundleId: "dev.pika.rtc-helper" });
				expect(existsSync(join(staged.appPath, "Contents", "MacOS", "pika-rtc-helper"))).toBe(true);
				expect(readFileSync(join(staged.appPath, "Contents", "Info.plist"), "utf8")).toContain("<string>dev.pika.rtc-helper</string>");
			} finally {
				staged.cleanup();
			}
			expect(existsSync(staged.appPath)).toBe(false);
		});
	});

	it("copies bundled pika-node in after-pack.mjs, configures signIgnore in electron-builder.mac.yml, and prunes non-target-arch native binaries", () => {
		const rawMacYml = readFileSync(resolve(desktopRoot, "electron-builder.mac.yml"), "utf8");
		const rawUnsignedYml = readFileSync(resolve(desktopRoot, "electron-builder.yml"), "utf8");
		expect(readFileSync(resolve(desktopRoot, "scripts", "after-pack.mjs"), "utf8")).toContain("pika-node");
		expect(readFileSync(resolve(desktopRoot, "scripts", "after-pack.mjs"), "utf8")).toContain("Assets.car");
		expect(rawMacYml).toContain("icon: build/icon.icns");
		expect(rawMacYml).toContain("CFBundleIconName: AppIcon");
		expect(rawUnsignedYml).toContain("icon: build/icon.icns");
		expect(rawUnsignedYml).toContain("CFBundleIconName: AppIcon");
		expect(existsSync(resolve(desktopRoot, "build", "Assets.car"))).toBe(true);
		expect(existsSync(resolve(desktopRoot, "build", "icon.icns"))).toBe(true);
		expect(existsSync(resolve(desktopRoot, "build", "icon.png"))).toBe(true);
		expect(existsSync(resolve(desktopRoot, "build", "AppIcon.icon", "icon.json"))).toBe(true);
		expect(readFileSync(resolve(desktopRoot, "src", "main", "index.ts"), "utf8")).toContain("!app.isPackaged");
		expect(rawMacYml).toContain("signIgnore:");
		expect(rawMacYml).toContain("quickjs-wasi/extensions");

		withTempDir("pika-mac-prune-node-", (dir) => {
			const seedFiles: Array<[string, number?]> = [
				["node_modules/.bin/dummy"],
				["node_modules/node-pty/third_party/conpty/win10-arm64/OpenConsole.exe"],
				["node_modules/node-pty/prebuilds/darwin-arm64/pty.node"],
				["node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper", 0o644],
				["node_modules/node-pty/prebuilds/darwin-x64/pty.node"],
				["node_modules/node-pty/prebuilds/win32-arm64/pty.node"],
				["node_modules/agent-desktop/bin/agent-desktop-darwin-arm64"],
				["node_modules/agent-desktop/bin/agent-desktop-darwin-x64"],
				["node_modules/agent-desktop/bin/agent-desktop-linux-arm64"],
				["node_modules/agent-desktop/bin/agent-desktop-win32-x64.exe"],
				["node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node"],
				["node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-x64/darwin-platform.node"],
				["node_modules/@earendil-works/pi-tui/native/linux/prebuilds/linux-x64/linux-platform-x11.node"],
				["packages/pika-node/tests/foo.test.ts"],
				["node_modules/foo.js.map"],
			];
			for (const [rel, mode] of seedFiles) {
				const full = join(dir, rel);
				mkdirSync(dirname(full), { recursive: true });
				writeFileSync(full, "x", mode ? { mode } : undefined);
			}

			buildMac.pruneStagedPikaNode(dir, "arm64");

			for (const [rel, expected] of [
				["node_modules/.bin", false],
				["node_modules/node-pty/third_party/conpty", false],
				["node_modules/node-pty/prebuilds/darwin-arm64/pty.node", true],
				["node_modules/node-pty/prebuilds/darwin-x64", false],
				["node_modules/node-pty/prebuilds/win32-arm64", false],
				["node_modules/agent-desktop/bin/agent-desktop-darwin-arm64", true],
				["node_modules/agent-desktop/bin/agent-desktop-darwin-x64", false],
				["node_modules/agent-desktop/bin/agent-desktop-linux-arm64", false],
				["node_modules/agent-desktop/bin/agent-desktop-win32-x64.exe", false],
				["node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node", true],
				["node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-x64", false],
				["node_modules/@earendil-works/pi-tui/native/linux", false],
				["packages/pika-node/tests", false],
				["node_modules/foo.js.map", false],
			] as const) {
				expect(existsSync(join(dir, rel)), rel).toBe(expected);
			}
			if (process.platform !== "win32") {
				expect(statSync(join(dir, "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper")).mode & 0o111).toBe(0o111);
			}
		});
	});

	it("dynamically mirrors every workspace package export into symlink-free .mjs shims", () => {
		const repoRoot = resolve(desktopRoot, "../..");
		withTempDir("pika-mac-shims-", (dir) => {
			const agentShimDir = join(dir, "node_modules", "@pika", "agent-modules");
			expect(
				buildMac.writeWorkspacePackageShim({ pkgName: "@pika/agent-modules", stagedPkgDir: resolve(repoRoot, "packages", "agent-modules"), shimDir: agentShimDir, relativePackagesDir: "agent-modules" }),
			).toMatchObject({ "./manifest": "./manifest.mjs", "./host-context": "./host-context.mjs" });
			expect(readFileSync(join(agentShimDir, "manifest.mjs"), "utf8")).toBe('export * from "../../../packages/agent-modules/manifest.ts";\n');
			expect(readFileSync(join(agentShimDir, "host-context.mjs"), "utf8")).toBe('export * from "../../../packages/agent-modules/host-context.ts";\n');
			expect(JSON.parse(readFileSync(join(agentShimDir, "package.json"), "utf8"))).toMatchObject({
				name: "@pika/agent-modules",
				type: "module",
				exports: { "./host-context": "./host-context.mjs" },
			});

			const protocolShimDir = join(dir, "node_modules", "@pika", "protocol");
			expect(
				buildMac.writeWorkspacePackageShim({ pkgName: "@pika/protocol", stagedPkgDir: resolve(repoRoot, "packages", "protocol"), shimDir: protocolShimDir, relativePackagesDir: "protocol" }),
			).toEqual({ ".": "./index.mjs", "./protocol": "./protocol.mjs", "./crypto": "./crypto.mjs" });
			expect(readFileSync(join(protocolShimDir, "index.mjs"), "utf8")).toBe('export * from "../../../packages/protocol/src/index.ts";\n');

			const customPkgDir = join(dir, "packages", "custom");
			mkdirSync(customPkgDir, { recursive: true });
			writeFileSync(join(customPkgDir, "package.json"), JSON.stringify({ name: "@pika/custom", version: "1.2.3", exports: { "./nested/helper": { import: "./src/nested/helper.ts" } } }));
			const customShimDir = join(dir, "node_modules", "@pika", "custom");
			expect(
				buildMac.writeWorkspacePackageShim({ pkgName: "@pika/custom", stagedPkgDir: customPkgDir, shimDir: customShimDir, relativePackagesDir: "custom" }),
			).toEqual({ "./nested/helper": "./nested/helper.mjs" });
			expect(readFileSync(join(customShimDir, "nested", "helper.mjs"), "utf8")).toBe('export * from "../../../../packages/custom/src/nested/helper.ts";\n');
		});
	});

	it("retries stagePikaNodeRuntime with --prefer-offline after resetting partial files from a failed --offline deploy and preserves stderr on failure", () => {
		withTempDir("pika-mac-stage-fallback-", (dir) => {
			const repoRoot = join(dir, "repo");
			const appRoot = join(dir, "app");
			mkdirSync(join(repoRoot, "packages", "pika-node"), { recursive: true });
			writeFileSync(join(repoRoot, "packages", "pika-node", "package.json"), JSON.stringify({ name: "@pika/node", version: "0.3.0" }));
			mkdirSync(join(repoRoot, "packages", "protocol"), { recursive: true });
			writeFileSync(join(repoRoot, "packages", "protocol", "package.json"), JSON.stringify({ name: "@pika/protocol", version: "0.3.0", exports: { ".": "./src/index.ts" } }));
			mkdirSync(join(repoRoot, "packages", "agent-modules"), { recursive: true });
			writeFileSync(join(repoRoot, "packages", "agent-modules", "package.json"), JSON.stringify({ name: "@pika/agent-modules", version: "0.3.0", exports: { "./manifest": "./manifest.ts" } }));
			mkdirSync(appRoot, { recursive: true });

			const calls: string[][] = [];
			const staged = buildMac.stagePikaNodeRuntime({
				appRoot,
				repoRoot,
				arch: "arm64",
				env: { PIKA_SKIP_STAGE_SMOKE: "1" },
				execFile: (_bin, args) => {
					calls.push([...args]);
					const targetDir = args[args.length - 1]!;
					if (args.includes("--offline")) {
						writeFileSync(join(targetDir, "partial.tmp"), "dirty");
						const err = new Error("Command failed") as Error & { stderr?: string };
						err.stderr = "ERR_PNPM_NO_OFFLINE_META";
						throw err;
					}
					expect(readdirSync(targetDir)).toEqual([]);
					mkdirSync(join(targetDir, "node_modules"), { recursive: true });
					mkdirSync(join(targetDir, "src"), { recursive: true });
					writeFileSync(join(targetDir, "package.json"), JSON.stringify({ name: "@pika/node", version: "0.3.0" }));
					writeFileSync(join(targetDir, "src", "cli.ts"), "export {};\n");
				},
			});
			try {
				expect(staged.staged).toBe(true);
				expect(calls).toHaveLength(2);
				expect(calls[0]).toContain("--offline");
				expect(calls[1]).toContain("--prefer-offline");
				expect(existsSync(staged.cliPath)).toBe(true);
			} finally {
				staged.cleanup();
			}

			expect(() =>
				buildMac.stagePikaNodeRuntime({
					appRoot,
					repoRoot,
					arch: "arm64",
					env: { PIKA_SKIP_STAGE_SMOKE: "1" },
					execFile: () => {
						const err = new Error("Command failed") as Error & { stderr?: string };
						err.stderr = "ERR_PNPM_FETCH_500 registry unavailable";
						throw err;
					},
				}),
			).toThrow(/ERR_PNPM_FETCH_500 registry unavailable/);
		});
	});
});

describe("macOS local installer (scripts/install-mac.mjs)", () => {
	it("parses install CLI flags and rejects invalid options", () => {
		expect(installMac.parseInstallArgs([])).toEqual({
			source: null, dest: null, arch: null, launch: true, verify: true, restartNode: true, forceRestartNode: false, dryRun: false, help: false,
		});
		expect(
			installMac.parseInstallArgs(["--", "--source", "./dist/mac-arm64/pika.app", "--dest=~/Applications", "--arm64", "--no-launch", "--no-verify", "--no-restart-node", "--force-restart-node", "--dry-run"]),
		).toEqual({
			source: "./dist/mac-arm64/pika.app", dest: "~/Applications", arch: "arm64", launch: false, verify: false, restartNode: false, forceRestartNode: true, dryRun: true, help: false,
		});
		expect(installMac.formatInstallUsage()).toContain("--no-launch");
		for (const [args, re] of [
			[["--arm64", "--x64"], /Conflicting architecture flags/],
			[["--source"], /Missing value for --source/],
			[["--unknown"], /Unknown argument: --unknown/],
		] as const) {
			expect(() => installMac.parseInstallArgs([...args])).toThrow(re);
		}
	});

	it("resolves dist/mac-* source candidates and expands destination paths safely", () => {
		const appRoot = "/repo/apps/desktop";
		expect(installMac.getDistAppCandidates({ appRoot, hostArch: "arm64" })[0]).toBe("/repo/apps/desktop/dist/mac-arm64/pika.app");
		expect(installMac.getDistAppCandidates({ appRoot, arch: "universal" })).toEqual(["/repo/apps/desktop/dist/mac-universal/pika.app"]);
		expect(installMac.resolveSourceAppPath({ appRoot, hostArch: "arm64", exists: (p) => p === "/repo/apps/desktop/dist/mac-universal/pika.app" })).toBe(
			"/repo/apps/desktop/dist/mac-universal/pika.app",
		);
		expect(installMac.resolveDestAppPath({ dest: null })).toBe("/Applications/pika.app");
		expect(installMac.resolveDestAppPath({ dest: "~/Applications", homeDir: "/Users/alice" })).toBe("/Users/alice/Applications/pika.app");
		expect(installMac.resolveDestAppPath({ dest: "~/Applications/Custom.app", homeDir: "/Users/alice" })).toBe("/Users/alice/Applications/Custom.app");
	});

	it("matches only pika.app Electron processes (including multiple app paths) and ignores background pika-node launchd daemons", () => {
		const dest = "/Applications/pika.app";
		const source = "/Users/dev/Code/pika/apps/desktop/dist/mac-arm64/pika.app";
		const ps = [
			`  101 ${dest}/Contents/MacOS/pika`,
			`  102 ${dest}/Contents/Frameworks/pika Helper (Renderer).app/Contents/MacOS/pika Helper (Renderer) --type=renderer`,
			`  103 ${dest}/Contents/Frameworks/pika Helper (GPU).app/Contents/MacOS/pika Helper (GPU) --type=gpu-process`,
			`  104 /opt/homebrew/bin/node ${dest}/Contents/Resources/pika-node/packages/pika-node/src/cli.ts daemon`,
			`  105 ${source}/Contents/MacOS/pika`,
			`  106 ${source}/Contents/Frameworks/pika Helper.app/Contents/MacOS/pika Helper --type=gpu-process`,
		].join("\n");

		expect(installMac.findAppProcesses(ps, dest)).toEqual({ mainPids: [101], allPids: [101, 102, 103] });
		expect(installMac.findAppProcesses(ps, [dest, source])).toEqual({ mainPids: [101, 105], allPids: [101, 102, 103, 105, 106] });
	});

	it("atomically swaps an existing bundle, rolls back cleanly on rename failure, and supports deferred backup cleanup with retries", () => {
		withTempDir("pika-install-swap-", (dir) => {
			const source = join(dir, "src", "pika.app");
			const dest = join(dir, "Applications", "pika.app");
			simulateDittoBundle(source, "new-version");
			simulateDittoBundle(dest, "old-version");

			const fakeDitto = makeVersionDitto();
			const result = installMac.atomicSwapAppBundle(source, dest, { execFn: fakeDitto, now: () => 1000, pid: 42 });
			expect(result.replacedExisting).toBe(true);
			expect(readFileSync(join(dest, "Contents", "version.txt"), "utf8")).toBe("new-version");
			expect(existsSync(result.backupPath)).toBe(false);
			expect(existsSync(result.stagingPath)).toBe(false);

			// Simulate swap failure after dest -> backup -> automatic rollback
			writeFileSync(join(source, "Contents", "version.txt"), "broken-version");
			let renameCalls = 0;
			expect(() =>
				installMac.atomicSwapAppBundle(source, dest, {
					execFn: fakeDitto,
					rename: (oldPath: string, newPath: string) => {
						if (++renameCalls === 2) throw new Error("EXDEV simulated swap failure");
						renameSync(oldPath, newPath);
					},
					now: () => 2000,
					pid: 42,
				}),
			).toThrow(/EXDEV simulated swap failure/);
			expect(readFileSync(join(dest, "Contents", "version.txt"), "utf8")).toBe("new-version");

			// Deferred backup cleanup with retries and idempotency
			writeFileSync(join(source, "Contents", "version.txt"), "v2");
			const rmCalls: Array<{ path: string; options: Parameters<typeof rmSync>[1] }> = [];
			const deferred = installMac.atomicSwapAppBundle(source, dest, {
				execFn: fakeDitto,
				rm: (target: Parameters<typeof rmSync>[0], options: Parameters<typeof rmSync>[1]) => {
					rmCalls.push({ path: String(target), options });
					rmSync(target, options);
				},
				now: () => 5000,
				pid: 77,
				deferBackupCleanup: true,
			});
			expect(deferred.replacedExisting).toBe(true);
			expect(readFileSync(join(dest, "Contents", "version.txt"), "utf8")).toBe("v2");
			expect(existsSync(deferred.backupPath)).toBe(true);
			expect(rmCalls).toEqual([]);
			expect(deferred.cleanupBackup()).toEqual({ removed: true });
			expect(existsSync(deferred.backupPath)).toBe(false);
			expect(rmCalls).toEqual([{ path: deferred.backupPath, options: { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } }]);
			expect(deferred.cleanupBackup()).toEqual({ removed: false, skipped: true });
			expect(rmCalls).toHaveLength(1);
		});
	});

	it("restarts com.pika.node LaunchAgent only when plist exists and service is loaded", async () => {
		const calls: Array<[string, string[]]> = [];
		const okExec = (file: string, args: string[]) => (calls.push([file, args]), "");

		expect(await installMac.restartLocalNodeLaunchAgent({ homeDir: "/Users/alice", uid: 501, exists: () => false, execFn: okExec, log: () => {} })).toEqual({
			restarted: false,
			reason: "not-installed",
		});
		expect(
			await installMac.restartLocalNodeLaunchAgent({
				homeDir: "/Users/alice",
				uid: 501,
				exists: () => true,
				execFn: (_f: string, args: string[]) => {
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

	it("defers com.pika.node LaunchAgent restart when active runs exist or idle cannot be confirmed unless forceRestartNode is true", async () => {
		await withTempDirAsync("pika-install-active-runs-", async (dir) => {
			const homeDir = join(dir, "home");
			const nodeHome = join(homeDir, ".pika-node");
			const plistPath = join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist");
			const statePath = join(nodeHome, "run", "state.json");
			mkdirSync(dirname(plistPath), { recursive: true });
			mkdirSync(dirname(statePath), { recursive: true });
			writeFileSync(plistPath, "<plist></plist>");

			const cases: Array<{
				state?: string | Record<string, unknown>;
				probe: { reachable: boolean; activeRuns?: number };
				force?: boolean;
				expected: Record<string, unknown>;
				expectedLog?: RegExp;
				kicked: boolean;
			}> = [
				{ state: { version: "0.3.0", buildNumber: 3, pid: 42424, activeRuns: 2 }, probe: { reachable: false }, expected: { restarted: false, reason: "active-runs", activeRuns: 2, deferred: true, serviceTarget: "gui/501/com.pika.node" }, expectedLog: /2 active agent run/, kicked: false },
				{ state: { version: "0.3.0", buildNumber: 3, pid: 99999, activeRuns: 0 }, probe: { reachable: false }, expected: { restarted: false, reason: "unconfirmed-idle", deferred: true, serviceTarget: "gui/501/com.pika.node" }, expectedLog: /could not confirm daemon is idle/, kicked: false },
				{ state: "{corrupt", probe: { reachable: false }, expected: { restarted: false, reason: "unconfirmed-idle", deferred: true, serviceTarget: "gui/501/com.pika.node" }, expectedLog: /could not confirm daemon is idle/, kicked: false },
				{ probe: { reachable: true }, expected: { restarted: false, reason: "unconfirmed-idle", deferred: true, serviceTarget: "gui/501/com.pika.node" }, expectedLog: /could not confirm daemon is idle/, kicked: false },
				{ probe: { reachable: true, activeRuns: 1 }, expected: { restarted: false, reason: "active-runs", activeRuns: 1, deferred: true, serviceTarget: "gui/501/com.pika.node" }, expectedLog: /1 active agent run/, kicked: false },
				{ probe: { reachable: true, activeRuns: 0 }, expected: { restarted: true, serviceTarget: "gui/501/com.pika.node" }, kicked: true },
				{ probe: { reachable: true, activeRuns: 2 }, force: true, expected: { restarted: true, serviceTarget: "gui/501/com.pika.node" }, kicked: true },
			];
			for (const c of cases) {
				if (c.state !== undefined) writeFileSync(statePath, typeof c.state === "string" ? c.state : JSON.stringify(c.state));
				const calls: Array<[string, string[]]> = [];
				const logs: string[] = [];
				const res = await installMac.restartLocalNodeLaunchAgent({
					homeDir,
					nodeHome,
					uid: 501,
					forceRestartNode: c.force ?? false,
					isPidAlive: (pid: number) => pid === 42424,
					probeSocket: async () => c.probe,
					execFn: (file: string, args: string[]) => (calls.push([file, args]), args[0] === "print" ? "state = running\n\tpid = 42424\n" : ""),
					log: (msg: string) => logs.push(msg),
				});
				expect(res).toEqual(c.expected);
				if (c.expectedLog) expect(logs.join("\n")).toMatch(c.expectedLog);
				expect(calls).toEqual(
					c.kicked
						? [["launchctl", ["print", "gui/501/com.pika.node"]], ["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]]]
						: [["launchctl", ["print", "gui/501/com.pika.node"]]],
				);
			}
		});
	});

	it("rewrites stale bundled .app cli.ts paths in com.pika.node.plist and reloads launchd", async () => {
		await withTempDirAsync("pika-install-plist-reconcile-", async (dir) => {
			const homeDir = join(dir, "home");
			const destPath = join(dir, "Applications", "pika.app");
			const plistPath = join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist");
			const expectedCli = join(destPath, "Contents", "Resources", "pika-node", "packages", "pika-node", "src", "cli.ts");
			const staleCli = "/Users/dev/Code/pika/apps/desktop/dist/mac-arm64/pika.app/Contents/Resources/pika-node/packages/pika-node/src/cli.ts";
			mkdirSync(dirname(plistPath), { recursive: true });
			mkdirSync(dirname(expectedCli), { recursive: true });
			writeFileSync(expectedCli, "// cli\n");
			writeFileSync(
				plistPath,
				`<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>${staleCli}</string><string>run</string></array></dict></plist>`,
			);

			const calls: Array<[string, string[]]> = [];
			// 1. Live PID without confirmed idle (unreachable socket & missing state.json) -> fail closed, defer plist write and reload!
			expect(
				await installMac.restartLocalNodeLaunchAgent({
					homeDir,
					uid: 501,
					destPath,
					isPidAlive: (pid: number) => pid === 88999,
					probeSocket: async () => ({ reachable: false }),
					execFn: (file: string, args: string[]) => (calls.push([file, args]), args[0] === "print" ? "state = running\n\tpid = 88999\n" : ""),
					log: () => {},
				}),
			).toEqual({ restarted: false, reason: "unconfirmed-idle", deferred: true, serviceTarget: "gui/501/com.pika.node", plistUpdateDeferred: true });
			expect(readFileSync(plistPath, "utf8")).toContain(staleCli);
			expect(calls).toEqual([["launchctl", ["print", "gui/501/com.pika.node"]]]);

			// 2. Idle -> rewrites plist and reloads launchd
			calls.length = 0;
			expect(
				await installMac.restartLocalNodeLaunchAgent({
					homeDir,
					uid: 501,
					destPath,
					probeSocket: async () => ({ reachable: false }),
					execFn: (file: string, args: string[]) => (calls.push([file, args]), ""),
					log: () => {},
				}),
			).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node", reloaded: true });
			const updated = readFileSync(plistPath, "utf8");
			expect(updated).toContain(`<string>${expectedCli}</string>`);
			expect(updated).not.toContain(staleCli);
			expect(calls).toEqual([
				["launchctl", ["print", "gui/501/com.pika.node"]],
				["launchctl", ["bootout", "gui/501/com.pika.node"]],
				["launchctl", ["bootstrap", "gui/501", plistPath]],
				["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
			]);

			// 3. Second run sees matching plist -> simple kickstart
			calls.length = 0;
			expect(
				await installMac.restartLocalNodeLaunchAgent({
					homeDir,
					uid: 501,
					destPath,
					probeSocket: async () => ({ reachable: false }),
					execFn: (file: string, args: string[]) => (calls.push([file, args]), ""),
					log: () => {},
				}),
			).toEqual({ restarted: true, serviceTarget: "gui/501/com.pika.node" });
			expect(calls).toEqual([
				["launchctl", ["print", "gui/501/com.pika.node"]],
				["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]],
			]);
		});
	});

	it("orchestrates pre-verify, quit, swap, post-verify, LaunchAgent kickstart, and relaunch", async () => {
		await withTempDirAsync("pika-install-full-", async (dir) => {
			const { source, destDir, dest, homeDir } = seedInstallFixture(dir);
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
					if (file === "ps") return running ? ` 9001 ${dest}/Contents/MacOS/pika\n` : "";
					if (file === "ditto") simulateDittoBundle(args[1]!);
					return "";
				},
			});
			expect(res).toMatchObject({ destPath: dest, launched: true, nodeRestart: { restarted: true, serviceTarget: "gui/501/com.pika.node" } });
			expect(killed).toEqual([[9001, "SIGTERM"]]);
			expect(calls.map(([cmd, args]) => `${cmd} ${args[0]}`)).toEqual([
				"codesign --verify", "ps -axo", "ps -axo", `ditto ${source}`, "xattr -dr", "codesign --verify", "launchctl print", "launchctl kickstart", "open -a",
			]);
		});
	});

	it("restarts com.pika.node before removing backupPath, cleans up across disabled/not-installed/not-loaded, and warns non-fatally on ENOTEMPTY", async () => {
		// 1. Kickstart before backup removal, backup removal before open -a
		await withTempDirAsync("pika-install-order-", async (dir) => {
			const { source, destDir, dest, homeDir } = seedInstallFixture(dir, "0.2.0", true);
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
					if (String(target) === expectedBackupPath) {
						timeline.push("rm backup");
						backupRmOptions = options;
					}
					rmSync(target, options);
				},
				execFn: (file: string, args: string[]) => {
					if (file === "ps") return "";
					if (file === "ditto") {
						timeline.push("ditto");
						simulateDittoBundle(args[1]!);
						return "";
					}
					if (file === "launchctl" && args[0] === "kickstart") backupExistsAtKickstart = existsSync(expectedBackupPath);
					timeline.push(`${file} ${args[0]}`);
					return "";
				},
			});
			expect(res).toMatchObject({ destPath: dest, replacedExisting: true, nodeRestart: { restarted: true, serviceTarget: "gui/501/com.pika.node" }, backupCleanup: { removed: true }, launched: true });
			expect(backupExistsAtKickstart).toBe(true);
			expect(existsSync(expectedBackupPath)).toBe(false);
			expect(existsSync(join(dest, "Contents", "Resources", "pika-node", "node_modules", "marker.txt"))).toBe(false);
			expect(backupRmOptions).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			expect(timeline).toEqual(["codesign --verify", "ditto", "xattr -dr", "codesign --verify", "launchctl print", "launchctl kickstart", "rm backup", "open -a"]);
		});

		// 2. Backup cleanup still runs when restartNode is disabled or LaunchAgent is not-installed / not-loaded
		for (const scenario of ["disabled", "not-installed", "not-loaded"] as const) {
			await withTempDirAsync(`pika-install-cleanup-${scenario}-`, async (dir) => {
				const { source, destDir, homeDir } = seedInstallFixture(dir, "0.2.0", true);
				const expectedBackupPath = join(destDir, ".pika.app.backup-5151-1000");
				if (scenario === "not-installed") rmSync(join(homeDir, "Library", "LaunchAgents", "com.pika.node.plist"), { force: true });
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
						if (file === "ditto") return simulateDittoBundle(args[1]!), "";
						if (scenario === "not-loaded" && file === "launchctl" && args[0] === "print") throw new Error("Could not find service");
						return "";
					},
				});
				expect(res.replacedExisting, scenario).toBe(true);
				expect(res.nodeRestart, scenario).toEqual({ restarted: false, reason: scenario });
				expect(res.backupCleanup, scenario).toEqual({ removed: true });
				expect(existsSync(expectedBackupPath), scenario).toBe(false);
			});
		}

		// 3. Stubborn ENOTEMPTY warns without aborting app launch
		await withTempDirAsync("pika-install-enotempty-", async (dir) => {
			const { source, destDir, dest, homeDir } = seedInstallFixture(dir, "0.2.0", true);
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
						throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${expectedBackupPath}'`), { code: "ENOTEMPTY" });
					}
					rmSync(target, options);
				},
				execFn: (file: string, args: string[]) => {
					execCalls.push([file, args]);
					if (file === "ditto") simulateDittoBundle(args[1]!);
					return "";
				},
			});
			expect(res).toMatchObject({ replacedExisting: true, nodeRestart: { restarted: true, serviceTarget: "gui/501/com.pika.node" }, backupCleanup: { removed: false }, launched: true });
			expect(res.backupCleanup?.error).toContain("ENOTEMPTY");
			expect(execCalls).toContainEqual(["launchctl", ["kickstart", "-k", "gui/501/com.pika.node"]]);
			expect(execCalls).toContainEqual(["open", ["-a", dest]]);
			expect(logs.some((line) => line.includes("Warning: could not remove backup bundle") && line.includes("ENOTEMPTY"))).toBe(true);
		});
	});

	it("supports --fast local dir signing (-c.mac.timestamp=none, skips 1Password & notarization) and --no-restart-node while blocking --dist/--require-notarize", () => {
		const parsed = buildMac.parseCliArgs(["--mode", "dir", "--fast", "--install", "--no-restart-node"]);
		expect(parsed).toMatchObject({ mode: "dir", fast: true, install: true, noRestartNode: true });
		expect(buildMac.shouldUseOnePassword(parsed, {}, { exists: () => true })).toBe(false);

		const plan = buildMac.resolveBuildPlan(parsed, { APPLE_API_KEY: "/tmp/key.p8", APPLE_API_KEY_ID: "ABC123", APPLE_API_ISSUER: "issuer-uuid" });
		expect(plan).toMatchObject({ fast: true, notarize: false, notarizeMode: "disabled" });
		for (const arg of ["-c.mac.timestamp=none", "-c.mac.notarize=false", "--dir"]) expect(plan.args).toContain(arg);

		expect(() => buildMac.parseCliArgs(["--dist", "--fast"])).toThrow(/Cannot combine --fast with --mode dist/);
		expect(() => buildMac.parseCliArgs(["--dir", "--fast", "--require-notarize"])).toThrow(/Cannot combine --fast with --require-notarize/);
		expect(() => buildMac.buildElectronBuilderArgs({ mode: "dist", notarize: false, fast: true })).toThrow(/Cannot enable fast signing/);
		expect(() => buildMac.buildElectronBuilderArgs({ mode: "dir", notarize: true, fast: true })).toThrow(/Cannot enable fast signing/);
	});
});
