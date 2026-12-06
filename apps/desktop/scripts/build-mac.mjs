import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installMacApp } from "./install-mac.mjs";

export const MAC_CONFIG_FILE = "electron-builder.mac.yml";
export const RTC_HELPER_BUNDLE_NAME = "PikaRtcHelper.app";
export const RTC_HELPER_BUNDLE_ID = "dev.pika.rtc-helper";
export const RTC_HELPER_EXECUTABLE_NAME = "pika-rtc-helper";
export const RTC_HELPER_STAGE_REL_DIR = join("build", "rtc-helper");
export const PIKA_NODE_STAGE_REL_DIR = join("build", "pika-node");

export const API_KEY_SOURCE_ENV_VARS = Object.freeze(["APPLE_API_KEY", "APPLE_API_KEY_CONTENT", "APPLE_API_KEY_BASE64"]);
export const API_KEY_METADATA_ENV_VARS = Object.freeze(["APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
export const API_KEY_ENV_VARS = Object.freeze(["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
export const APPLE_ID_ENV_VARS = Object.freeze(["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]);
export const KEYCHAIN_PROFILE_ENV_VARS = Object.freeze(["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"]);

const VALID_MODES = new Set(["dir", "dist"]);
const VALID_ARCHES = new Set(["arm64", "x64", "universal"]);
const BEGIN_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----";
const END_PRIVATE_KEY = "-----END PRIVATE KEY-----";
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const DEFAULT_SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_APP_ROOT = resolve(dirname(DEFAULT_SCRIPT_PATH), "..");
const DEFAULT_REPO_ROOT = resolve(DEFAULT_APP_ROOT, "../..");

function hasEnv(env, key) {
	const value = env[key];
	return typeof value === "string" && value.trim().length > 0;
}

function isTruthyFlag(value) {
	if (typeof value !== "string") return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "true" || normalized === "1";
}

/**
 * Returns true when running in CI (GitHub Actions or generic CI=true / CI=1).
 * CI runs must strictly bypass local 1Password CLI resolution.
 */
export function isCiEnv(env = process.env) {
	return isTruthyFlag(env.CI) || isTruthyFlag(env.GITHUB_ACTIONS);
}

/**
 * Resolve the path to the `.env.op` secret reference file.
 * Matches `scripts/with-secrets.sh`: absolute `PIKA_OP_ENV_FILE` is used as-is;
 * relative `PIKA_OP_ENV_FILE` is checked against `cwd` first, then `repoRoot`.
 */
export function resolveOnePasswordEnvFile(env = process.env, options = {}) {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	const cwd = options.cwd ?? process.cwd();
	const fileExists = options.exists ?? existsSync;

	if (hasEnv(env, "PIKA_OP_ENV_FILE")) {
		const raw = env.PIKA_OP_ENV_FILE.trim();
		if (isAbsolute(raw)) {
			return raw;
		}
		const cwdCandidate = resolve(cwd, raw);
		if (fileExists(cwdCandidate)) {
			return cwdCandidate;
		}
		return resolve(repoRoot, raw);
	}

	return resolve(repoRoot, ".env.op");
}

/**
 * Pure predicate deciding whether `build-mac.mjs` should re-exec itself through
 * `scripts/with-secrets.sh --scope macos` to inject missing local 1Password secrets.
 */
export function shouldUseOnePassword(parsed = {}, env = process.env, paths = {}) {
	if (parsed.help || parsed.noOp || parsed.fast) {
		return false;
	}
	if (isCiEnv(env) || isTruthyFlag(env.PIKA_NO_OP) || isTruthyFlag(env.PIKA_SECRETS_LOADED)) {
		return false;
	}

	const repoRoot = paths.repoRoot ?? DEFAULT_REPO_ROOT;
	const fileExists = paths.exists ?? existsSync;
	const withSecretsScript = paths.withSecretsScript ?? resolve(repoRoot, "scripts", "with-secrets.sh");
	const envFile = paths.envFile ?? resolveOnePasswordEnvFile(env, { repoRoot, cwd: paths.cwd, exists: fileExists });

	return fileExists(withSecretsScript) && fileExists(envFile);
}

/**
 * Build arguments for re-executing this script through `scripts/with-secrets.sh --scope macos`.
 * Passes `--no-op` to the inner invocation as defense-in-depth against re-exec loops when
 * all macOS credentials are already set in the caller's environment.
 */
export function buildOnePasswordReexecArgs({ scriptPath = DEFAULT_SCRIPT_PATH, argv = [], envFile = null, nodePath = process.execPath }) {
	const args = ["--scope", "macos"];
	if (envFile !== null) {
		args.push("--env-file", envFile);
	}
	args.push("--", nodePath, scriptPath, "--no-op", ...argv);
	return args;
}

/**
 * Parse CLI arguments for `scripts/build-mac.mjs`.
 *
 * Supported flags:
 * - `--mode <dir|dist>` / `--mode=<dir|dist>` / `--dir` / `--dist` (default: `dist`)
 * - `--require-notarize`
 * - `--no-notarize`
 * - `--fast`
 * - `--no-op`
 * - `--dry-run`
 * - `--arm64` | `--x64` | `--universal`
 * - `--install`
 * - `--no-launch`
 * - `--no-restart-node`
 * - `--dest <path>` / `--dest=<path>`
 * - `-h` | `--help`
 */
export function parseCliArgs(argv) {
	let mode = "dist";
	let requireNotarize = false;
	let noNotarize = false;
	let fast = false;
	let noOp = false;
	let dryRun = false;
	let arch = null;
	let install = false;
	let noLaunch = false;
	let noRestartNode = false;
	let dest = null;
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
		if (arg === "--fast") {
			fast = true;
			continue;
		}
		if (arg === "--no-op") {
			noOp = true;
			continue;
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--install") {
			install = true;
			continue;
		}
		if (arg === "--no-launch") {
			noLaunch = true;
			continue;
		}
		if (arg === "--no-restart-node") {
			noRestartNode = true;
			continue;
		}
		if (arg === "--dest") {
			const next = argv[i + 1];
			if (!next || next.startsWith("-")) {
				throw new Error("Missing value for --dest.");
			}
			dest = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--dest=")) {
			const value = arg.slice("--dest=".length);
			if (!value) {
				throw new Error("Missing value for --dest.");
			}
			dest = value;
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
	if (fast && requireNotarize) {
		throw new Error("Cannot combine --fast with --require-notarize (Apple notarization requires a secure timestamp).");
	}
	if (fast && mode !== "dir") {
		throw new Error("Cannot combine --fast with --mode dist (use --mode dir for local fast builds).");
	}

	return { mode, requireNotarize, noNotarize, fast, noOp, dryRun, arch, install, noLaunch, noRestartNode, dest, help };
}

function validatePrivateKeyPem(pemText, source) {
	if (pemText.includes("\0") || pemText.includes("op://")) {
		throw new Error(`Invalid ${source}: expected a PKCS#8 private key PEM containing "${BEGIN_PRIVATE_KEY}" and "${END_PRIVATE_KEY}".`);
	}

	const trimmed = pemText.trim();
	if (!trimmed.startsWith(BEGIN_PRIVATE_KEY) || !trimmed.endsWith(END_PRIVATE_KEY)) {
		throw new Error(`Invalid ${source}: expected a PKCS#8 private key PEM containing "${BEGIN_PRIVATE_KEY}" and "${END_PRIVATE_KEY}".`);
	}

	const inner = trimmed.slice(BEGIN_PRIVATE_KEY.length, trimmed.length - END_PRIVATE_KEY.length);
	if (inner.includes("-----BEGIN ") || inner.includes("-----END ")) {
		throw new Error(`Invalid ${source}: expected a single PKCS#8 private key PEM block.`);
	}

	const lines = trimmed.split("\n").map((line) => line.trim());
	if (lines.length >= 3 && lines[0] === BEGIN_PRIVATE_KEY && lines[lines.length - 1] === END_PRIVATE_KEY) {
		const bodyLines = lines.slice(1, -1).filter((line) => line.length > 0);
		if (bodyLines.length === 0) {
			throw new Error(`Invalid ${source}: private key PEM body between "${BEGIN_PRIVATE_KEY}" and "${END_PRIVATE_KEY}" is empty.`);
		}
		return `${[BEGIN_PRIVATE_KEY, ...bodyLines, END_PRIVATE_KEY].join("\n")}\n`;
	}

	// Single-line / space-collapsed PEM (common when pasting a .p8 key into a 1Password
	// single-line password/text field): strip whitespace and re-wrap into canonical 64-char lines.
	const compactBody = inner.replace(/\s+/g, "");
	if (compactBody.length === 0) {
		throw new Error(`Invalid ${source}: private key PEM body between "${BEGIN_PRIVATE_KEY}" and "${END_PRIVATE_KEY}" is empty.`);
	}
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compactBody) || compactBody.length % 4 === 1) {
		throw new Error(`Invalid ${source}: private key PEM body is not valid base64.`);
	}
	const wrappedLines = compactBody.match(/.{1,64}/g) ?? [];
	return `${[BEGIN_PRIVATE_KEY, ...wrappedLines, END_PRIVATE_KEY].join("\n")}\n`;
}

/**
 * Decode, normalize, and validate an inline App Store Connect `.p8` private key from
 * `APPLE_API_KEY_CONTENT` (raw multi-line PEM or single-line `\n`-escaped PEM) or
 * `APPLE_API_KEY_BASE64` (base64-encoded PEM). Never echoes secret content in errors.
 */
export function parseInlineAppleApiKey(source, rawValue) {
	if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
		throw new Error(`Invalid ${source}: value is empty.`);
	}

	if (source === "APPLE_API_KEY_CONTENT") {
		const normalized = rawValue
			.replace(/\\r\\n/g, "\n")
			.replace(/\\n/g, "\n")
			.replace(/\r\n/g, "\n")
			.replace(/\r/g, "\n")
			.trim();
		return validatePrivateKeyPem(normalized, source);
	}

	if (source === "APPLE_API_KEY_BASE64") {
		const compact = rawValue.replace(/\s+/g, "");
		if (compact.length === 0 || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
			throw new Error(`Invalid ${source}: value is not valid base64-encoded .p8 PEM data.`);
		}
		const decoded = Buffer.from(compact, "base64").toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
		return validatePrivateKeyPem(decoded, source);
	}

	throw new Error(`Unsupported inline API key source: ${source}.`);
}

/**
 * Validate and materialize an inline `.p8` private key into a `0600` file inside a
 * fresh `0700` temporary directory. Caller must always invoke `cleanup()`.
 */
export function materializeAppleApiKeyFile(source, rawValue, options = {}) {
	const pem = parseInlineAppleApiKey(source, rawValue);
	const baseDir = options.baseDir ?? tmpdir();
	const dirPath = mkdtempSync(join(baseDir, "pika-apple-api-key-"));
	let cleaned = false;

	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		try {
			rmSync(dirPath, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup during exit/signal handling
		}
	};

	try {
		chmodSync(dirPath, 0o700);
		const keyPath = join(dirPath, "AuthKey.p8");
		writeFileSync(keyPath, pem, { encoding: "utf8", mode: 0o600 });
		chmodSync(keyPath, 0o600);
		return { dirPath, keyPath, cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

/**
 * Inspect notarization environment variables for `electron-builder` v26 (`notarytool`).
 *
 * Fails fast on partial, malformed, or conflicting credential sets so misconfigured
 * local shells or CI jobs fail before building.
 */
export function detectNotarizationConfig(env = process.env) {
	const apiSourcesPresent = API_KEY_SOURCE_ENV_VARS.filter((key) => hasEnv(env, key));
	if (apiSourcesPresent.length > 1) {
		throw new Error(
			`Conflicting App Store Connect API key sources configured (${apiSourcesPresent.join(", ")}). ` +
				"Provide only one of APPLE_API_KEY, APPLE_API_KEY_CONTENT, or APPLE_API_KEY_BASE64.",
		);
	}

	const apiMetaPresent = API_KEY_METADATA_ENV_VARS.filter((key) => hasEnv(env, key));
	const apiMetaMissing = API_KEY_METADATA_ENV_VARS.filter((key) => !hasEnv(env, key));
	const hasAnyApiVar = apiSourcesPresent.length > 0 || apiMetaPresent.length > 0;

	if (hasAnyApiVar) {
		if (apiSourcesPresent.length === 0) {
			const missing = ["APPLE_API_KEY", ...apiMetaMissing];
			throw new Error(
				`Incomplete App Store Connect API key notarization credentials: set ${apiMetaPresent.join(", ")}, ` +
					`missing ${missing.join(", ")} (or provide APPLE_API_KEY_CONTENT / APPLE_API_KEY_BASE64 instead of APPLE_API_KEY).`,
			);
		}
		if (apiMetaMissing.length > 0) {
			const present = [...apiSourcesPresent, ...apiMetaPresent];
			throw new Error(
				`Incomplete App Store Connect API key notarization credentials: set ${present.join(", ")}, missing ${apiMetaMissing.join(", ")}.`,
			);
		}
	}

	const apiKeySource = apiSourcesPresent.length === 1 && apiMetaMissing.length === 0 ? apiSourcesPresent[0] : null;
	const apiKeyComplete = apiKeySource !== null;
	if (apiKeyComplete && (apiKeySource === "APPLE_API_KEY_CONTENT" || apiKeySource === "APPLE_API_KEY_BASE64")) {
		parseInlineAppleApiKey(apiKeySource, env[apiKeySource]);
	}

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
		const vars = [apiKeySource, ...API_KEY_METADATA_ENV_VARS];
		configured.push({
			mode: "api-key",
			apiKeySource,
			label: `App Store Connect API key (${vars.join(", ")})`,
			vars,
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
export function buildElectronBuilderArgs({ mode, notarize, fast = false, arch = null, configFile = MAC_CONFIG_FILE }) {
	if (!VALID_MODES.has(mode)) {
		throw new Error(`Invalid build mode: ${mode} (expected "dir" or "dist").`);
	}
	if (arch !== null && !VALID_ARCHES.has(arch)) {
		throw new Error(`Invalid architecture: ${arch} (expected "arm64", "x64", or "universal").`);
	}
	if (fast && mode !== "dir") {
		throw new Error("Cannot enable fast signing for --mode dist.");
	}
	if (fast && notarize) {
		throw new Error("Cannot enable fast signing when notarization is enabled.");
	}

	const args = ["--mac"];
	if (mode === "dir") {
		args.push("--dir");
	}
	args.push("--publish", "never", "-c", configFile, `-c.mac.notarize=${notarize ? "true" : "false"}`);
	if (fast) {
		args.push("-c.mac.timestamp=none");
	}
	if (arch !== null) {
		args.push(`--${arch}`);
	}
	return args;
}

/**
 * Resolve the complete macOS signing & notarization build plan.
 */
export function resolveBuildPlan(options, env = process.env) {
	const { mode = "dist", requireNotarize = false, noNotarize = false, fast = false, arch = null } = options;
	if (!VALID_MODES.has(mode)) {
		throw new Error(`Invalid build mode: ${mode} (expected "dir" or "dist").`);
	}
	if (requireNotarize && noNotarize) {
		throw new Error("Cannot combine --require-notarize and --no-notarize.");
	}
	if (fast && requireNotarize) {
		throw new Error("Cannot combine --fast with --require-notarize (Apple notarization requires a secure timestamp).");
	}
	if (fast && mode !== "dir") {
		throw new Error("Cannot combine --fast with --mode dist (use --mode dir for local fast builds).");
	}

	let notarize = false;
	let notarizeMode = "none";
	let apiKeySource = null;
	let reason = "";
	let credentialVars = [];

	if (fast) {
		notarize = false;
		notarizeMode = "disabled";
		reason = "disabled via --fast (local dev signing without Apple TSA timestamp)";
	} else if (noNotarize) {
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
						"Set App Store Connect API key env vars (APPLE_API_KEY, APPLE_API_KEY_CONTENT, or APPLE_API_KEY_BASE64, plus APPLE_API_KEY_ID and APPLE_API_ISSUER), " +
						"Apple ID env vars (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID), " +
						"or APPLE_KEYCHAIN_PROFILE.",
				);
			}
			notarize = false;
			notarizeMode = "none";
			reason =
				"no notarization credentials set (set APPLE_API_KEY|APPLE_API_KEY_CONTENT|APPLE_API_KEY_BASE64 + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID to enable)";
		} else {
			notarize = true;
			notarizeMode = detected.mode;
			apiKeySource = detected.apiKeySource ?? null;
			reason = `enabled via ${detected.label}`;
			credentialVars = detected.vars;
		}
	}

	const args = buildElectronBuilderArgs({ mode, notarize, fast, arch, configFile: MAC_CONFIG_FILE });
	return {
		mode,
		arch,
		configFile: MAC_CONFIG_FILE,
		fast,
		notarize,
		notarizeMode,
		apiKeySource,
		reason,
		credentialVars,
		args,
	};
}

/**
 * Prepare a child environment for `electron-builder`, materializing inline `.p8`
 * keys into a temporary `0600` file inside a `0700` directory when needed, and
 * guaranteeing cleanup on completion, error, or process exit.
 */
export async function withPreparedBuildEnv(plan, env, runner, options = {}) {
	const childEnv = { ...env };
	let materializedKey = null;

	const onProcessExit = () => {
		materializedKey?.cleanup();
	};

	try {
		if (plan.notarize && plan.notarizeMode === "api-key") {
			if (plan.apiKeySource === "APPLE_API_KEY") {
				const keyPath = env.APPLE_API_KEY.trim();
				if (keyPath.includes("-----BEGIN ") || keyPath.includes("\n")) {
					throw new Error(
						"APPLE_API_KEY must be a path to a .p8 file on disk. Use APPLE_API_KEY_CONTENT for raw PEM text or APPLE_API_KEY_BASE64 for base64-encoded PEM.",
					);
				}
				if (!existsSync(keyPath)) {
					throw new Error(`APPLE_API_KEY file not found at ${keyPath}. APPLE_API_KEY must point to the .p8 key file on disk.`);
				}
			} else if (plan.apiKeySource === "APPLE_API_KEY_CONTENT" || plan.apiKeySource === "APPLE_API_KEY_BASE64") {
				materializedKey = materializeAppleApiKeyFile(plan.apiKeySource, env[plan.apiKeySource], {
					baseDir: options.tempBaseDir,
				});
				process.once("exit", onProcessExit);
				childEnv.APPLE_API_KEY = materializedKey.keyPath;
				delete childEnv.APPLE_API_KEY_CONTENT;
				delete childEnv.APPLE_API_KEY_BASE64;
			}
		}

		return await runner(childEnv, materializedKey?.cleanup);
	} finally {
		process.off("exit", onProcessExit);
		materializedKey?.cleanup();
	}
}

function runChildProcess(bin, args, { cwd, env, label, onCleanup }) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(bin, args, {
			cwd,
			env,
			stdio: "inherit",
		});

		let settled = false;
		let forwarded = false;
		const signalHandlers = new Map();

		const detachHandlers = () => {
			for (const [sig, handler] of signalHandlers) {
				process.off(sig, handler);
			}
			signalHandlers.clear();
		};

		const finish = (fn) => {
			if (settled) return;
			settled = true;
			detachHandlers();
			onCleanup?.();
			fn();
		};

		for (const sig of FORWARDED_SIGNALS) {
			const handler = () => {
				onCleanup?.();
				if (child.exitCode === null && child.signalCode === null) {
					try {
						child.kill(forwarded ? "SIGKILL" : sig);
						forwarded = true;
					} catch {
						// Child may already have exited
					}
				}
			};
			signalHandlers.set(sig, handler);
			process.on(sig, handler);
		}

		child.once("error", (error) => {
			finish(() => {
				rejectPromise(new Error(`Failed to launch ${label} (${bin}): ${error.message}`));
			});
		});

		child.once("close", (code, signal) => {
			finish(() => {
				if (signal) {
					rejectPromise(new Error(`${label} terminated by signal ${signal}`));
					return;
				}
				resolvePromise(code ?? 1);
			});
		});
	});
}

export function formatUsage() {
	return [
		"Usage: node scripts/build-mac.mjs [options]",
		"",
		"Options:",
		"  --mode <dir|dist>    Build signed unpacked .app (dir) or .dmg + .zip (dist) [default: dist]",
		"  --dir                Shorthand for --mode dir (pack:mac:signed)",
		"  --dist               Shorthand for --mode dist (dist:mac)",
		"  --require-notarize   Require notarization credentials and fail fast if missing/partial",
		"  --no-notarize        Skip notarization even when APPLE_* env vars are present",
		"  --fast               Local dev fast signing for --mode dir (skips Apple TSA timestamp & notarization)",
		"  --no-op              Skip local 1Password (.env.op) secret injection and use current env vars only",
		"  --dry-run            Validate flags & credentials and print the build plan without running electron-builder",
		"  --arm64|--x64|--universal  Override target macOS architecture (defaults to host arch)",
		"  --install            Atomically install built pika.app into /Applications (or --dest) and relaunch",
		"  --no-launch          When used with --install, skip opening pika.app after installation",
		"  --no-restart-node    When used with --install, skip restarting com.pika.node LaunchAgent",
		"  --dest <path>        Override target install directory or .app path when used with --install",
		"  -h, --help           Show this help message",
	].join("\n");
}

function renderRtcHelperPlist(version = "0.1.0") {
	const cleanVersion = String(version).replace(/[&<>"']/g, "");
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
\t<string>${cleanVersion || "0.1.0"}</string>
\t<key>CFBundleVersion</key>
\t<string>${cleanVersion || "0.1.0"}</string>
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

/**
 * Resolves a prebuilt `PikaRtcHelper.app` bundle or raw `pika-rtc-helper` binary to bundle inside
 * macOS `Contents/Resources/PikaRtcHelper.app` (RFC-005 §3.3).
 */
export function resolveRtcHelperSource(env = process.env, paths = {}) {
	const repoRoot = paths.repoRoot ?? DEFAULT_REPO_ROOT;
	const fileExists = paths.exists ?? existsSync;

	if (hasEnv(env, "PIKA_RTC_HELPER_APP")) {
		const candidate = resolve(env.PIKA_RTC_HELPER_APP.trim());
		if (fileExists(join(candidate, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME))) {
			return { kind: "app", path: candidate };
		}
	}
	if (hasEnv(env, "PIKA_RTC_HELPER_BIN")) {
		const candidate = resolve(env.PIKA_RTC_HELPER_BIN.trim());
		if (fileExists(candidate)) {
			return { kind: "binary", path: candidate };
		}
	}

	const distApp = resolve(repoRoot, "crates", "pika-rtc-helper", "dist", RTC_HELPER_BUNDLE_NAME);
	if (fileExists(join(distApp, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME))) {
		return { kind: "app", path: distApp };
	}
	const releaseBin = resolve(repoRoot, "crates", "pika-rtc-helper", "target", "release", RTC_HELPER_EXECUTABLE_NAME);
	if (fileExists(releaseBin)) {
		return { kind: "binary", path: releaseBin };
	}
	return null;
}

/**
 * Stages `PikaRtcHelper.app` (`CFBundleIdentifier = dev.pika.rtc-helper`) under
 * `apps/desktop/build/rtc-helper/PikaRtcHelper.app` for `electron-builder.mac.yml` `extraResources`.
 * Returns `{ staged, appPath, bundleId, source, cleanup }`.
 */
export function stageRtcHelperApp({ appRoot = DEFAULT_APP_ROOT, repoRoot = DEFAULT_REPO_ROOT, env = process.env, version = "0.1.0" } = {}) {
	const stageDir = resolve(appRoot, RTC_HELPER_STAGE_REL_DIR);
	const stagedAppPath = join(stageDir, RTC_HELPER_BUNDLE_NAME);
	const source = resolveRtcHelperSource(env, { repoRoot });

	if (!source) {
		return {
			staged: false,
			appPath: stagedAppPath,
			bundleId: RTC_HELPER_BUNDLE_ID,
			source: null,
			cleanup: () => {},
		};
	}

	mkdirSync(stageDir, { recursive: true });
	rmSync(stagedAppPath, { recursive: true, force: true });

	if (source.kind === "app") {
		cpSync(source.path, stagedAppPath, { recursive: true, preserveTimestamps: true });
	} else {
		const macOsDir = join(stagedAppPath, "Contents", "MacOS");
		const resourcesDir = join(stagedAppPath, "Contents", "Resources");
		mkdirSync(macOsDir, { recursive: true });
		mkdirSync(resourcesDir, { recursive: true });
		const binTarget = join(macOsDir, RTC_HELPER_EXECUTABLE_NAME);
		copyFileSync(source.path, binTarget);
		chmodSync(binTarget, 0o755);
		writeFileSync(join(stagedAppPath, "Contents", "Info.plist"), renderRtcHelperPlist(version), {
			encoding: "utf8",
			mode: 0o644,
		});
	}

	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		try {
			rmSync(stagedAppPath, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of staged bundle.
		}
	};

	return {
		staged: true,
		appPath: stagedAppPath,
		bundleId: RTC_HELPER_BUNDLE_ID,
		source,
		cleanup,
	};
}

const PIKA_NODE_PRUNE_DIR_NAMES = new Set(["tests", "test", "__tests__", ".vitest", "coverage", ".vite", ".vite-temp"]);

function removeMatchingEntries(dirPath, predicate) {
	if (!existsSync(dirPath)) return;
	for (const entry of readdirSync(dirPath)) {
		const full = join(dirPath, entry);
		let st;
		try {
			st = lstatSync(full);
		} catch {
			continue;
		}
		if (predicate(entry, full, st)) {
			rmSync(full, { recursive: true, force: true });
			continue;
		}
		if (st.isDirectory() && !st.isSymbolicLink()) {
			removeMatchingEntries(full, predicate);
		}
	}
}

/**
 * Prunes non-target-arch native binaries, test directories, source maps, and broken/unneeded symlinks
 * from a staged `pika-node` runtime so Apple Developer ID signing and notarization only encounter
 * valid macOS Mach-O binaries for the target architecture.
 */
export function pruneStagedPikaNode(stageDir, arch = process.arch) {
	const allowedDarwinArches = arch === "universal" ? new Set(["darwin-arm64", "darwin-x64"]) : new Set([`darwin-${arch || process.arch}`]);

	const nodeModulesDir = join(stageDir, "node_modules");

	// Drop `.bin` symlink shims (unused by `pika-node` at runtime and noisy for app-bundle signing).
	rmSync(join(nodeModulesDir, ".bin"), { recursive: true, force: true });

	// Prune non-target `node-pty` prebuilds, Windows ConPTY binaries, and ensure `spawn-helper` is `0755` before signing.
	rmSync(join(nodeModulesDir, "node-pty", "third_party", "conpty"), { recursive: true, force: true });
	rmSync(join(nodeModulesDir, "@earendil-works", "pi-coding-agent", "examples"), { recursive: true, force: true });
	const ptyPrebuildsDir = join(nodeModulesDir, "node-pty", "prebuilds");
	if (existsSync(ptyPrebuildsDir)) {
		for (const entry of readdirSync(ptyPrebuildsDir)) {
			const entryPath = join(ptyPrebuildsDir, entry);
			if (!allowedDarwinArches.has(entry)) {
				rmSync(entryPath, { recursive: true, force: true });
				continue;
			}
			const helperPath = join(entryPath, "spawn-helper");
			if (existsSync(helperPath)) {
				chmodSync(helperPath, 0o755);
			}
		}
	}

	// Prune non-target `@earendil-works/pi-tui` native prebuilds.
	const piTuiNativeDir = join(nodeModulesDir, "@earendil-works", "pi-tui", "native");
	if (existsSync(piTuiNativeDir)) {
		for (const osEntry of readdirSync(piTuiNativeDir)) {
			if (osEntry !== "darwin") {
				rmSync(join(piTuiNativeDir, osEntry), { recursive: true, force: true });
			}
		}
		const darwinPrebuilds = join(piTuiNativeDir, "darwin", "prebuilds");
		if (existsSync(darwinPrebuilds)) {
			for (const entry of readdirSync(darwinPrebuilds)) {
				if (!allowedDarwinArches.has(entry)) {
					rmSync(join(darwinPrebuilds, entry), { recursive: true, force: true });
				}
			}
		}
	}

	// Prune non-target `agent-desktop` binaries (Linux ELF, Windows PE, non-target Darwin arch).
	const agentDesktopBinDir = join(nodeModulesDir, "agent-desktop", "bin");
	if (existsSync(agentDesktopBinDir)) {
		for (const entry of readdirSync(agentDesktopBinDir)) {
			if (entry.includes("-linux-") || entry.includes("-win32-") || entry.endsWith(".exe") || entry.endsWith(".exe.sha256")) {
				rmSync(join(agentDesktopBinDir, entry), { recursive: true, force: true });
				continue;
			}
			const darwinMatch = /-(darwin-(?:arm64|x64))(?:\.sha256)?$/.exec(entry);
			if (darwinMatch?.[1] && !allowedDarwinArches.has(darwinMatch[1])) {
				rmSync(join(agentDesktopBinDir, entry), { recursive: true, force: true });
			}
		}
	}

	// Remove test trees, maps, and stray metadata from staged packages and node_modules.
	removeMatchingEntries(stageDir, (entry, _full, st) => {
		if (entry === ".DS_Store" || entry === ".node-path" || entry === ".node-path.tmp") return true;
		if (st.isDirectory() && PIKA_NODE_PRUNE_DIR_NAMES.has(entry)) return true;
		if (st.isFile() && (entry.endsWith(".map") || entry.endsWith(".test.ts") || entry.endsWith(".test.mjs"))) return true;
		return false;
	});

	// Eliminate any leftover symlinks inside `node_modules` so extraResources copy & codesign stay 100% file-clean.
	removeMatchingEntries(nodeModulesDir, (_entry, _full, st) => st.isSymbolicLink());
}

/**
 * Writes a symlink-free `.mjs` re-export shim under `node_modules/@pika/<pkg>` mirroring every
 * subpath declared in the staged workspace package's real `package.json` `exports` map so Node's
 * built-in TypeScript stripping resolves `.ts` sources placed under `packages/<dir>/`.
 */
export function writeWorkspacePackageShim({ pkgName, stagedPkgDir, shimDir, relativePackagesDir }) {
	const rawPkg = JSON.parse(readFileSync(join(stagedPkgDir, "package.json"), "utf8"));
	const rawExports =
		typeof rawPkg.exports === "string"
			? { ".": rawPkg.exports }
			: rawPkg.exports && typeof rawPkg.exports === "object"
				? rawPkg.exports
				: { ".": "./src/index.ts" };
	const shimExports = {};
	mkdirSync(shimDir, { recursive: true });

	for (const [subpath, targetSpec] of Object.entries(rawExports)) {
		const target =
			typeof targetSpec === "string"
				? targetSpec
				: targetSpec && typeof targetSpec === "object"
					? (targetSpec.import ?? targetSpec.default)
					: null;
		if (typeof target !== "string" || target.length === 0) continue;

		const cleanSubpath = subpath === "." ? "index" : subpath.replace(/^\.\//, "");
		const shimRelPath = `./${cleanSubpath}.mjs`;
		const shimAbsPath = join(shimDir, `${cleanSubpath}.mjs`);
		const depth = cleanSubpath.split("/").length - 1;
		const up = "../".repeat(3 + depth);
		const normalizedTarget = target.replace(/^\.\//, "");

		mkdirSync(dirname(shimAbsPath), { recursive: true });
		writeFileSync(shimAbsPath, `export * from "${up}packages/${relativePackagesDir}/${normalizedTarget}";\n`, "utf8");
		shimExports[subpath] = shimRelPath;
	}

	writeFileSync(
		join(shimDir, "package.json"),
		`${JSON.stringify(
			{
				name: pkgName,
				version: typeof rawPkg.version === "string" ? rawPkg.version : "0.1.0",
				private: true,
				type: "module",
				exports: shimExports,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	return shimExports;
}

/**
 * Stages a self-contained, symlink-free `pika-node` runtime under `apps/desktop/build/pika-node/`
 * for `electron-builder.mac.yml` `extraResources` (`Contents/Resources/pika-node`).
 *
 * Workspace packages (`@pika/protocol`, `@pika/agent-modules`, `@pika/node`) are placed under
 * `packages/` (outside `node_modules/`) and re-exported through thin `.mjs` shims in
 * `node_modules/@pika/*` so Node 22.19+ native TypeScript stripping works without symlinks.
 */
export function stagePikaNodeRuntime({
	appRoot = DEFAULT_APP_ROOT,
	repoRoot = DEFAULT_REPO_ROOT,
	arch = process.arch,
	env = process.env,
} = {}) {
	const stageDir = resolve(appRoot, PIKA_NODE_STAGE_REL_DIR);
	const sourceNodePkg = resolve(repoRoot, "packages", "pika-node", "package.json");
	if (isTruthyFlag(env.PIKA_SKIP_STAGE_PIKA_NODE) || !existsSync(sourceNodePkg)) {
		return {
			staged: false,
			stageDir,
			cliPath: join(stageDir, "packages", "pika-node", "src", "cli.ts"),
			cleanup: () => {},
		};
	}

	rmSync(stageDir, { recursive: true, force: true });
	mkdirSync(stageDir, { recursive: true });

	const cleanup = () => {
		try {
			rmSync(stageDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of staged pika-node runtime.
		}
	};

	const deployTmp = mkdtempSync(join(tmpdir(), "pika-node-stage-"));
	try {
		const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
		execFileSync(
			pnpmBin,
			["--filter", "@pika/node", "--prod", "deploy", "--legacy", "--config.node-linker=hoisted", "--offline", deployTmp],
			{
				cwd: repoRoot,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

		const packagesDir = join(stageDir, "packages");
		const stagedNodePkgDir = join(packagesDir, "pika-node");
		const stagedProtocolDir = join(packagesDir, "protocol");
		const stagedAgentModulesDir = join(packagesDir, "agent-modules");
		mkdirSync(stagedNodePkgDir, { recursive: true });

		// Copy hoisted production dependencies into `build/pika-node/node_modules`.
		const deployNodeModules = join(deployTmp, "node_modules");
		const targetNodeModules = join(stageDir, "node_modules");
		cpSync(deployNodeModules, targetNodeModules, { recursive: true });

		// Move `@pika/protocol` and `@pika/agent-modules` outside `node_modules/` so Node's built-in
		// TypeScript type-stripping accepts their `.ts` sources, and replace them with `.mjs` shims.
		const deployedProtocol = join(targetNodeModules, "@pika", "protocol");
		const deployedAgentModules = join(targetNodeModules, "@pika", "agent-modules");
		if (existsSync(deployedProtocol)) {
			renameSync(deployedProtocol, stagedProtocolDir);
		} else {
			cpSync(resolve(repoRoot, "packages", "protocol"), stagedProtocolDir, { recursive: true });
		}
		if (existsSync(deployedAgentModules)) {
			renameSync(deployedAgentModules, stagedAgentModulesDir);
		} else {
			cpSync(resolve(repoRoot, "packages", "agent-modules"), stagedAgentModulesDir, { recursive: true });
		}

		// Copy `@pika/node` package files into `build/pika-node/packages/pika-node/`.
		for (const item of ["package.json", "bin", "src", "scripts"]) {
			const srcItem = join(deployTmp, item);
			if (existsSync(srcItem)) {
				cpSync(srcItem, join(stagedNodePkgDir, item), { recursive: true });
			}
		}
		const launcherBin = join(stagedNodePkgDir, "bin", "pika-node");
		if (existsSync(launcherBin)) {
			chmodSync(launcherBin, 0o755);
		}

		// Write thin `.mjs` re-export shims under `node_modules/@pika/*` dynamically from each
		// workspace package's real `package.json` `exports` map (zero symlinks, never misses new subpaths!).
		writeWorkspacePackageShim({
			pkgName: "@pika/protocol",
			stagedPkgDir: stagedProtocolDir,
			shimDir: join(targetNodeModules, "@pika", "protocol"),
			relativePackagesDir: "protocol",
		});
		writeWorkspacePackageShim({
			pkgName: "@pika/agent-modules",
			stagedPkgDir: stagedAgentModulesDir,
			shimDir: join(targetNodeModules, "@pika", "agent-modules"),
			relativePackagesDir: "agent-modules",
		});

		pruneStagedPikaNode(stageDir, arch);

		// Fast import smoke test so missing subpath exports or broken shims fail at build time.
		if (!isTruthyFlag(env.PIKA_SKIP_STAGE_SMOKE)) {
			const stagedCli = join(stagedNodePkgDir, "src", "cli.ts");
			const stagedAgentHost = join(stagedNodePkgDir, "src", "agent-host.ts");
			// Pass target via env so `process.argv[1]` stays empty and `agent-host.ts`'s
			// `isRunningAsEntrypoint()` guard does not start a worker loop during smoke import.
			execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.env.PIKA_SMOKE_MODULE).href);',
				],
				{
					cwd: stageDir,
					env: { ...env, PIKA_SMOKE_MODULE: stagedAgentHost },
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			execFileSync(process.execPath, [stagedCli, "--version"], { cwd: stageDir, env, stdio: ["ignore", "pipe", "pipe"] });
		}

		return {
			staged: true,
			stageDir,
			cliPath: join(stagedNodePkgDir, "src", "cli.ts"),
			cleanup,
		};
	} catch (error) {
		cleanup();
		throw error;
	} finally {
		rmSync(deployTmp, { recursive: true, force: true });
	}
}

function resolveElectronBuilderBin(appRoot) {
	const localBin = resolve(appRoot, "node_modules", ".bin", "electron-builder");
	return existsSync(localBin) ? localBin : "electron-builder";
}

export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
	const parsed = parseCliArgs(argv);
	if (parsed.help) {
		console.log(formatUsage());
		return 0;
	}

	const scriptPath = options.scriptPath ?? DEFAULT_SCRIPT_PATH;
	const appRoot = options.appRoot ?? resolve(dirname(scriptPath), "..");
	const repoRoot = options.repoRoot ?? resolve(appRoot, "../..");
	const cwd = options.cwd ?? process.cwd();
	const withSecretsScript = options.withSecretsScript ?? resolve(repoRoot, "scripts", "with-secrets.sh");
	const envFile = options.envFile ?? resolveOnePasswordEnvFile(env, { repoRoot, cwd });

	if (shouldUseOnePassword(parsed, env, { repoRoot, cwd, withSecretsScript, envFile })) {
		const reexecArgs = buildOnePasswordReexecArgs({
			scriptPath,
			argv,
			envFile: hasEnv(env, "PIKA_OP_ENV_FILE") || options.envFile !== undefined ? envFile : null,
		});
		return await runChildProcess(withSecretsScript, reexecArgs, {
			cwd: appRoot,
			env,
			label: "with-secrets.sh",
		});
	}

	const plan = resolveBuildPlan(parsed, env);

	console.log(`[build-mac] mode=${plan.mode} config=${plan.configFile} arch=${plan.arch ?? `${process.arch} (host)`}`);
	if (plan.fast) {
		console.log("[build-mac] fast=true (local Developer ID signing with -c.mac.timestamp=none)");
	}
	console.log(`[build-mac] notarization=${plan.notarize ? "enabled" : "skipped"} (${plan.reason})`);
	console.log(`[build-mac] command: electron-builder ${plan.args.join(" ")}`);
	if (parsed.install) {
		console.log(
			`[build-mac] post-build install: dest=${parsed.dest ?? "/Applications/pika.app"} launch=${!parsed.noLaunch} restartNode=${!parsed.noRestartNode}`,
		);
	}

	if (parsed.dryRun) {
		console.log("[build-mac] --dry-run set; skipping electron-builder execution.");
		return 0;
	}

	const platform = options.platform ?? process.platform;
	if (platform !== "darwin") {
		throw new Error(`Signed macOS builds must run on macOS (current platform: ${platform}).`);
	}

	const mainEntry = resolve(appRoot, "out", "main", "index.js");
	const rendererEntry = resolve(appRoot, "out", "renderer", "index.html");
	if (!existsSync(mainEntry) || !existsSync(rendererEntry)) {
		throw new Error(`Missing built desktop bundle in ${resolve(appRoot, "out")}. Run 'pnpm --filter @pika/desktop run build' first.`);
	}

	const stagedRtcHelper = stageRtcHelperApp({ appRoot, repoRoot, env });
	if (stagedRtcHelper.staged) {
		console.log(`[build-mac] staged ${RTC_HELPER_BUNDLE_NAME} (${RTC_HELPER_BUNDLE_ID}) from ${stagedRtcHelper.source.path}`);
	}

	const stagedPikaNode = stagePikaNodeRuntime({ appRoot, repoRoot, arch: plan.arch ?? process.arch, env });
	if (stagedPikaNode.staged) {
		console.log(`[build-mac] staged bundled pika-node runtime at ${stagedPikaNode.stageDir}`);
	}

	const builderBin = options.builderBin ?? resolveElectronBuilderBin(appRoot);
	let exitCode = 1;
	try {
		exitCode = await withPreparedBuildEnv(
			plan,
			env,
			(childEnv, cleanup) =>
				runChildProcess(builderBin, plan.args, {
					cwd: appRoot,
					env: childEnv,
					label: "electron-builder",
					onCleanup: () => {
						cleanup?.();
						stagedRtcHelper.cleanup();
						stagedPikaNode.cleanup();
					},
				}),
			{ tempBaseDir: options.tempBaseDir },
		);
	} finally {
		stagedRtcHelper.cleanup();
		stagedPikaNode.cleanup();
	}

	if (exitCode === 0 && parsed.install) {
		const installer = options.installFn ?? installMacApp;
		await installer({
			appRoot,
			cwd,
			arch: plan.arch,
			dest: parsed.dest,
			launch: !parsed.noLaunch,
			...(parsed.noRestartNode ? { restartNode: false } : {}),
			platform,
		});
	}

	return exitCode;
}

const isDirectExecution = process.argv[1] !== undefined && resolve(process.argv[1]) === DEFAULT_SCRIPT_PATH;
if (isDirectExecution) {
	main()
		.then((exitCode) => {
			process.exitCode = exitCode;
		})
		.catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[build-mac] Error: ${message}`);
			process.exitCode = 1;
		});
}
