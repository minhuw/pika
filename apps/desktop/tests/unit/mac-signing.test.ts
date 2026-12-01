import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface ParsedCliArgs {
	mode: "dir" | "dist";
	requireNotarize: boolean;
	noNotarize: boolean;
	dryRun: boolean;
	arch: "arm64" | "x64" | "universal" | null;
	help: boolean;
}

interface NotarizationConfig {
	mode: "none" | "api-key" | "apple-id" | "keychain-profile";
	label: string;
	vars: string[];
}

interface BuildPlan {
	mode: "dir" | "dist";
	arch: "arm64" | "x64" | "universal" | null;
	configFile: string;
	notarize: boolean;
	notarizeMode: "none" | "disabled" | "skipped-dir" | "api-key" | "apple-id" | "keychain-profile";
	reason: string;
	credentialVars: string[];
	args: string[];
}

interface BuildMacModule {
	MAC_CONFIG_FILE: string;
	API_KEY_ENV_VARS: readonly string[];
	APPLE_ID_ENV_VARS: readonly string[];
	KEYCHAIN_PROFILE_ENV_VARS: readonly string[];
	parseCliArgs: (argv: string[]) => ParsedCliArgs;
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

const FULL_API_KEY_ENV = {
	APPLE_API_KEY: "/tmp/AuthKey_ABC123DEF4.p8",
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
				APPLE_ID: "",
				APPLE_TEAM_ID: "\t",
			}),
		).toEqual({
			mode: "none",
			label: "none",
			vars: [],
		});
	});

	it("detects App Store Connect API key credentials", () => {
		const config = buildMac.detectNotarizationConfig(FULL_API_KEY_ENV);
		expect(config.mode).toBe("api-key");
		expect(config.vars).toEqual(["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
	});

	it("allows APPLE_TEAM_ID to coexist alongside a complete API key credential set", () => {
		const config = buildMac.detectNotarizationConfig({
			...FULL_API_KEY_ENV,
			APPLE_TEAM_ID: "TEAM123456",
		});
		expect(config.mode).toBe("api-key");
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
		expect(() => buildMac.detectNotarizationConfig({ APPLE_API_ISSUER: "issuer-uuid" })).toThrow(
			/Incomplete App Store Connect API key.*missing APPLE_API_KEY, APPLE_API_KEY_ID/,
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
				...FULL_API_KEY_ENV,
				APPLE_KEYCHAIN_PROFILE: "pika-notary",
			}),
		).toThrow(/Conflicting notarization credentials.*api-key and keychain-profile/);
	});
});

describe("build-mac CLI parsing, build plan resolution, and electron-builder args", () => {
	it("parses CLI flags including pnpm `--` separator, mode aliases, and arch flags", () => {
		expect(buildMac.parseCliArgs(["--mode", "dir"])).toEqual({
			mode: "dir",
			requireNotarize: false,
			noNotarize: false,
			dryRun: false,
			arch: null,
			help: false,
		});
		expect(buildMac.parseCliArgs(["--mode=dist", "--", "--require-notarize", "--arm64", "--dry-run"])).toEqual({
			mode: "dist",
			requireNotarize: true,
			noNotarize: false,
			dryRun: true,
			arch: "arm64",
			help: false,
		});
		expect(buildMac.parseCliArgs(["--dir", "--no-notarize", "--universal"])).toEqual({
			mode: "dir",
			requireNotarize: false,
			noNotarize: true,
			dryRun: false,
			arch: "universal",
			help: false,
		});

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
		expect(defaultDirPlan.args).toContain("--dir");
		expect(defaultDirPlan.args).toContain("-c.mac.notarize=false");

		const forcedDirPlan = buildMac.resolveBuildPlan({ mode: "dir", requireNotarize: true }, FULL_API_KEY_ENV);
		expect(forcedDirPlan.notarize).toBe(true);
		expect(forcedDirPlan.notarizeMode).toBe("api-key");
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
		expect(apiKeyPlan.args).toContain("-c.mac.notarize=true");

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

	it("supports --dry-run end-to-end without leaking secret values and fails fast when required creds are missing", () => {
		const secretPassword = "super-secret-app-password-value";
		const okRun = spawnSync(process.execPath, [buildMacScriptPath, "--mode", "dist", "--dry-run"], {
			cwd: desktopRoot,
			env: {
				PATH: process.env.PATH,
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

		const missingReqRun = spawnSync(process.execPath, [buildMacScriptPath, "--mode", "dist", "--require-notarize", "--dry-run"], {
			cwd: desktopRoot,
			env: { PATH: process.env.PATH },
			encoding: "utf8",
		});
		expect(missingReqRun.status).toBe(1);
		expect(missingReqRun.stderr).toContain("Notarization is required (--require-notarize)");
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
});
