import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAC_CONFIG_FILE = "electron-builder.mac.yml";

export const API_KEY_ENV_VARS = Object.freeze(["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
export const APPLE_ID_ENV_VARS = Object.freeze(["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]);
export const KEYCHAIN_PROFILE_ENV_VARS = Object.freeze(["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"]);

const VALID_MODES = new Set(["dir", "dist"]);
const VALID_ARCHES = new Set(["arm64", "x64", "universal"]);

function hasEnv(env, key) {
	const value = env[key];
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Parse CLI arguments for `scripts/build-mac.mjs`.
 *
 * Supported flags:
 * - `--mode <dir|dist>` / `--mode=<dir|dist>` / `--dir` / `--dist` (default: `dist`)
 * - `--require-notarize`
 * - `--no-notarize`
 * - `--dry-run`
 * - `--arm64` | `--x64` | `--universal`
 * - `-h` | `--help`
 */
export function parseCliArgs(argv) {
	let mode = "dist";
	let requireNotarize = false;
	let noNotarize = false;
	let dryRun = false;
	let arch = null;
	let help = false;

	const setArch = (nextArch) => {
		if (arch !== null && arch !== nextArch) {
			throw new Error(`Conflicting architecture flags: --${arch} and --${nextArch}. Specify at most one.`);
		}
		arch = nextArch;
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}
		if (arg === "--dir") {
			mode = "dir";
			continue;
		}
		if (arg === "--dist") {
			mode = "dist";
			continue;
		}
		if (arg === "--mode") {
			const next = argv[i + 1];
			if (!next || !VALID_MODES.has(next)) {
				throw new Error(`Invalid or missing value for --mode: ${next ?? "<none>"} (expected "dir" or "dist").`);
			}
			mode = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--mode=")) {
			const value = arg.slice("--mode=".length);
			if (!VALID_MODES.has(value)) {
				throw new Error(`Invalid value for --mode: ${value || "<empty>"} (expected "dir" or "dist").`);
			}
			mode = value;
			continue;
		}
		if (arg === "--require-notarize") {
			requireNotarize = true;
			continue;
		}
		if (arg === "--no-notarize") {
			noNotarize = true;
			continue;
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--arm64" || arg === "--x64" || arg === "--universal") {
			setArch(arg.slice(2));
			continue;
		}
		throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
	}

	if (requireNotarize && noNotarize) {
		throw new Error("Cannot combine --require-notarize and --no-notarize.");
	}

	return { mode, requireNotarize, noNotarize, dryRun, arch, help };
}

/**
 * Inspect notarization environment variables for `electron-builder` v26 (`notarytool`).
 *
 * Fails fast on partial or conflicting credential sets so misconfigured local shells
 * or CI jobs fail before building.
 */
export function detectNotarizationConfig(env = process.env) {
	const apiPresent = API_KEY_ENV_VARS.filter((key) => hasEnv(env, key));
	const apiMissing = API_KEY_ENV_VARS.filter((key) => !hasEnv(env, key));
	if (apiPresent.length > 0 && apiMissing.length > 0) {
		throw new Error(
			`Incomplete App Store Connect API key notarization credentials: set ${apiPresent.join(", ")}, missing ${apiMissing.join(", ")}.`,
		);
	}
	const apiKeyComplete = apiMissing.length === 0;

	const appleIdPresent = APPLE_ID_ENV_VARS.filter((key) => hasEnv(env, key));
	const appleIdMissing = APPLE_ID_ENV_VARS.filter((key) => !hasEnv(env, key));
	const hasAppleIdCore = hasEnv(env, "APPLE_ID") || hasEnv(env, "APPLE_APP_SPECIFIC_PASSWORD");
	const hasTeamId = hasEnv(env, "APPLE_TEAM_ID");
	const appleIdComplete = appleIdMissing.length === 0;

	const hasKeychainProfile = hasEnv(env, "APPLE_KEYCHAIN_PROFILE");
	const hasKeychain = hasEnv(env, "APPLE_KEYCHAIN");

	if (hasAppleIdCore && !appleIdComplete) {
		throw new Error(
			`Incomplete Apple ID notarization credentials: set ${appleIdPresent.join(", ")}, missing ${appleIdMissing.join(", ")}.`,
		);
	}

	if (hasKeychain && !hasKeychainProfile) {
		throw new Error("Incomplete Keychain notarization credentials: set APPLE_KEYCHAIN, missing APPLE_KEYCHAIN_PROFILE.");
	}

	// Allow APPLE_TEAM_ID to coexist when another full method (e.g. API key) is configured,
	// because electron-builder only selects Apple ID when APPLE_ID or APPLE_APP_SPECIFIC_PASSWORD is set.
	if (!apiKeyComplete && !hasKeychainProfile && hasTeamId && !hasAppleIdCore) {
		throw new Error("Incomplete Apple ID notarization credentials: set APPLE_TEAM_ID, missing APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD.");
	}

	const configured = [];
	if (apiKeyComplete) {
		configured.push({
			mode: "api-key",
			label: "App Store Connect API key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER)",
			vars: [...API_KEY_ENV_VARS],
		});
	}
	if (appleIdComplete) {
		configured.push({
			mode: "apple-id",
			label: "Apple ID (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID)",
			vars: [...APPLE_ID_ENV_VARS],
		});
	}
	if (hasKeychainProfile) {
		configured.push({
			mode: "keychain-profile",
			label: hasKeychain ? "Keychain profile (APPLE_KEYCHAIN_PROFILE, APPLE_KEYCHAIN)" : "Keychain profile (APPLE_KEYCHAIN_PROFILE)",
			vars: hasKeychain ? ["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"] : ["APPLE_KEYCHAIN_PROFILE"],
		});
	}

	if (configured.length > 1) {
		throw new Error(
			`Conflicting notarization credentials configured (${configured.map((item) => item.mode).join(" and ")}). Provide only one notarization credential set.`,
		);
	}

	if (configured.length === 1) {
		return configured[0];
	}

	return { mode: "none", label: "none", vars: [] };
}

/**
 * Construct CLI arguments for `electron-builder` v26.
 */
export function buildElectronBuilderArgs({ mode, notarize, arch = null, configFile = MAC_CONFIG_FILE }) {
	if (!VALID_MODES.has(mode)) {
		throw new Error(`Invalid build mode: ${mode} (expected "dir" or "dist").`);
	}
	if (arch !== null && !VALID_ARCHES.has(arch)) {
		throw new Error(`Invalid architecture: ${arch} (expected "arm64", "x64", or "universal").`);
	}

	const args = ["--mac"];
	if (mode === "dir") {
		args.push("--dir");
	}
	args.push("--publish", "never", "-c", configFile, `-c.mac.notarize=${notarize ? "true" : "false"}`);
	if (arch !== null) {
		args.push(`--${arch}`);
	}
	return args;
}

/**
 * Resolve the complete macOS signing & notarization build plan.
 */
export function resolveBuildPlan(options, env = process.env) {
	const { mode = "dist", requireNotarize = false, noNotarize = false, arch = null } = options;
	if (!VALID_MODES.has(mode)) {
		throw new Error(`Invalid build mode: ${mode} (expected "dir" or "dist").`);
	}
	if (requireNotarize && noNotarize) {
		throw new Error("Cannot combine --require-notarize and --no-notarize.");
	}

	let notarize = false;
	let notarizeMode = "none";
	let reason = "";
	let credentialVars = [];

	if (noNotarize) {
		notarize = false;
		notarizeMode = "disabled";
		reason = "disabled via --no-notarize";
	} else if (mode === "dir" && !requireNotarize) {
		notarize = false;
		notarizeMode = "skipped-dir";
		reason = "skipped by default for unpacked --dir builds (pass --require-notarize to enable)";
	} else {
		const detected = detectNotarizationConfig(env);
		if (detected.mode === "none") {
			if (requireNotarize) {
				throw new Error(
					"Notarization is required (--require-notarize), but no notarization credentials are set. " +
						"Set App Store Connect API key env vars (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER), " +
						"Apple ID env vars (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID), " +
						"or APPLE_KEYCHAIN_PROFILE.",
				);
			}
			notarize = false;
			notarizeMode = "none";
			reason =
				"no notarization credentials set (set APPLE_API_KEY/APPLE_API_KEY_ID/APPLE_API_ISSUER or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID to enable)";
		} else {
			notarize = true;
			notarizeMode = detected.mode;
			reason = `enabled via ${detected.label}`;
			credentialVars = detected.vars;
		}
	}

	const args = buildElectronBuilderArgs({ mode, notarize, arch, configFile: MAC_CONFIG_FILE });
	return {
		mode,
		arch,
		configFile: MAC_CONFIG_FILE,
		notarize,
		notarizeMode,
		reason,
		credentialVars,
		args,
	};
}

function formatUsage() {
	return [
		"Usage: node scripts/build-mac.mjs [options]",
		"",
		"Options:",
		"  --mode <dir|dist>    Build signed unpacked .app (dir) or .dmg + .zip (dist) [default: dist]",
		"  --dir                Shorthand for --mode dir (pack:mac:signed)",
		"  --dist               Shorthand for --mode dist (dist:mac)",
		"  --require-notarize   Require notarization credentials and fail fast if missing/partial",
		"  --no-notarize        Skip notarization even when APPLE_* env vars are present",
		"  --dry-run            Validate flags & credentials and print the build plan without running electron-builder",
		"  --arm64|--x64|--universal  Override target macOS architecture (defaults to host arch)",
		"  -h, --help           Show this help message",
	].join("\n");
}

function resolveElectronBuilderBin(appRoot) {
	const localBin = resolve(appRoot, "node_modules", ".bin", "electron-builder");
	return existsSync(localBin) ? localBin : "electron-builder";
}

function main(argv = process.argv.slice(2), env = process.env) {
	const parsed = parseCliArgs(argv);
	if (parsed.help) {
		console.log(formatUsage());
		return 0;
	}

	const plan = resolveBuildPlan(parsed, env);
	const here = dirname(fileURLToPath(import.meta.url));
	const appRoot = resolve(here, "..");

	console.log(`[build-mac] mode=${plan.mode} config=${plan.configFile} arch=${plan.arch ?? `${process.arch} (host)`}`);
	console.log(`[build-mac] notarization=${plan.notarize ? "enabled" : "skipped"} (${plan.reason})`);
	console.log(`[build-mac] command: electron-builder ${plan.args.join(" ")}`);

	if (parsed.dryRun) {
		console.log("[build-mac] --dry-run set; skipping electron-builder execution.");
		return 0;
	}

	if (process.platform !== "darwin") {
		throw new Error(`Signed macOS builds must run on macOS (current platform: ${process.platform}).`);
	}

	const mainEntry = resolve(appRoot, "out", "main", "index.js");
	const rendererEntry = resolve(appRoot, "out", "renderer", "index.html");
	if (!existsSync(mainEntry) || !existsSync(rendererEntry)) {
		throw new Error(`Missing built desktop bundle in ${resolve(appRoot, "out")}. Run 'pnpm --filter @pika/desktop run build' first.`);
	}

	if (plan.notarize && plan.notarizeMode === "api-key") {
		const keyPath = env.APPLE_API_KEY.trim();
		if (!existsSync(keyPath)) {
			throw new Error(`APPLE_API_KEY file not found at ${keyPath}. APPLE_API_KEY must point to the .p8 key file on disk.`);
		}
	}

	const builderBin = resolveElectronBuilderBin(appRoot);
	const result = spawnSync(builderBin, plan.args, {
		cwd: appRoot,
		env,
		stdio: "inherit",
	});

	if (result.error) {
		throw new Error(`Failed to launch electron-builder (${builderBin}): ${result.error.message}`);
	}
	if (result.signal) {
		throw new Error(`electron-builder terminated by signal ${result.signal}`);
	}
	return result.status ?? 1;
}

const isDirectExecution = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
	try {
		process.exitCode = main();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[build-mac] Error: ${message}`);
		process.exitCode = 1;
	}
}
